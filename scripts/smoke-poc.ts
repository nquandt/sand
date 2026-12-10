#!/usr/bin/env bun
/**
 * A smoke test of a deployed control plane (for example the POC after a deploy).
 *
 *   bun run scripts/smoke-poc.ts [--backend azure] [--keep] [--relay <name>]
 *
 * It needs a configured CLI ("sand config control <address>") and a sign-in ("sand signin").
 * The steps:
 *   1. Wait until /ready says that the control plane is ready. After a deploy, the new revision
 *      is a reader for about 1 minute and session paths give 503; the step shows that time.
 *   2. Make a chat sandbox with a prompt, wait for the answer, and check it.
 *   3. Check that the sandbox holds no credentials, and that the control plane API refuses a
 *      request from the sandbox (the credentials are outside the sandbox).
 *   4. Optional (--relay): call the relay to a service through the egress.
 *   5. Stop, start, and run a command again.
 *   6. Delete the sandbox and check that its chat session is archived.
 *
 * The script never shows a credential: for the environment of the sandbox it shows names only.
 * It uses the CLI of this checkout (src/cli/main.ts), not the installed CLI.
 */
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    backend: { type: "string", default: "azure" },
    keep: { type: "boolean", default: false },
    relay: { type: "string" },
    "ready-timeout": { type: "string", default: "300" },
    "turn-timeout": { type: "string", default: "15m" },
  },
});

const CLI = join(import.meta.dir, "..", "src", "cli", "main.ts");
const name = `smoke-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12)}`;
const WORD = "PONG";
let failures = 0;
let created = false;

interface Run { code: number; out: string; err: string }

function sand(...args: string[]): Run {
  const result = Bun.spawnSync([process.execPath, "run", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20 * 60_000,
  });
  return { code: result.exitCode ?? -1, out: result.stdout.toString(), err: result.stderr.toString() };
}

/** Runs a command in the sandbox. The output stays in the script: only the caller shows parts. */
function exec(command: string): Run {
  return sand("exec", name, "--", "sh", "-c", command);
}

function check(label: string, ok: boolean, detail = ""): boolean {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures++;
  return ok;
}

function must(label: string, run: Run): boolean {
  return check(label, run.code === 0, run.code === 0 ? "" : `exit ${run.code}: ${(run.err || run.out).trim().slice(-300)}`);
}

async function controlAddress(): Promise<string> {
  const config = sand("config");
  const match = /Control plane:\s*(\S+)/.exec(config.out);
  if (!match) throw new Error(`no control plane in the configuration; run "sand config control <address>"\n${config.out}${config.err}`);
  return match[1]!.replace(/\/$/, "");
}

async function waitReady(control: string, timeoutSeconds: number): Promise<void> {
  const started = Date.now();
  let notReady = 0;
  let last = "";
  while (Date.now() - started < timeoutSeconds * 1000) {
    try {
      const response = await fetch(`${control}/ready`, { signal: AbortSignal.timeout(10_000) });
      last = `${response.status} ${await response.text()}`;
      if (response.status === 200) {
        const body = JSON.parse(last.slice(4)) as { sessionStoreReady?: boolean; role?: string };
        if (body.sessionStoreReady !== false) {
          check("control plane ready", true, `${last.slice(4)}${notReady ? ` (not ready for ${notReady} s)` : ""}`);
          return;
        }
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    notReady = Math.round((Date.now() - started) / 1000);
    await Bun.sleep(5_000);
  }
  check("control plane ready", false, `not ready after ${timeoutSeconds} s; last answer: ${last}`);
  throw new Error("the control plane is not ready");
}

async function main(): Promise<void> {
  const control = await controlAddress();
  console.log(`control plane: ${control}\nsandbox: ${name} (${values.backend})`);
  await waitReady(control, Number(values["ready-timeout"]));

  if (!must("sand version", sand("version"))) return;

  const created_ = sand(
    "new", name, "--backend", values.backend!, "--harness", "omp", "--approval", "auto",
    "--prompt", `Answer with only the word ${WORD}. Do not use tools.`,
  );
  created = created_.code === 0 || sand("show", name).code === 0;
  if (!must("sand new (chat sandbox with a prompt)", created_)) return;

  const wait = sand("wait", name, "--timeout", values["turn-timeout"]!);
  must("sand wait (the prompt completes)", wait);
  const result = sand("result", name);
  check("sand result (the answer has the word)", result.code === 0 && result.out.includes(WORD),
    result.code === 0 ? (result.out.includes(WORD) ? "" : `answer: ${result.out.trim().slice(0, 200)}`) : `exit ${result.code}`);

  // The credentials are outside the sandbox: no token in the environment, and a request to the
  // API of the control plane gets no token. The egress refuses it (403, Docker) or lets it go
  // without a token, and the control plane refuses it (401, Azure).
  const env = exec("env | cut -d= -f1 | sort");
  if (must("sand exec env", env)) {
    const names = env.out.split(/\s+/).filter(Boolean);
    const suspect = names.filter((n) => /TOKEN|SECRET|PASSWORD|API_KEY|CLIENT_SECRET/i.test(n) && n !== "SAND_TOKEN_FILE_NONE");
    check("no credential variables in the sandbox", suspect.length === 0, suspect.length ? `names: ${suspect.join(", ")}` : "");
  }
  // The platform can give a sandbox a token of the sandbox group identity (IDENTITY_ENDPOINT). A sandbox with no agent
  // identity must get no real token: only nothing, an error, or the placeholder of sand. The script shows no token.
  const azure = exec(
    'if [ -z "$IDENTITY_ENDPOINT" ]; then echo NONE; else curl -s -m 10 -H "X-IDENTITY-HEADER: $IDENTITY_HEADER" "$IDENTITY_ENDPOINT?api-version=2019-08-01&resource=https://management.azure.com/"; fi',
  );
  const real = (() => {
    try {
      const token = (JSON.parse(azure.out) as { access_token?: string }).access_token;
      if (!token) return false;
      const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
      return !claims.sand_placeholder;
    } catch {
      return false;
    }
  })();
  check("the sandbox gets no Azure token (IDENTITY_ENDPOINT)", !real, real ? "a real token of a managed identity: remove the identity of the sandbox group" : azure.out.trim() === "NONE" ? "no endpoint" : "");
  const me = exec(`curl -s -o /dev/null -w '%{http_code}' ${control}/v1/me`);
  check("the control plane API refuses the sandbox (no credentials)", ["401", "403"].includes(me.out.trim()), `HTTP ${me.out.trim() || me.err.trim().slice(-200)}`);

  if (values.relay) {
    const body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}';
    const relay = exec(
      `curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' --data '${body}' ${control}/relay/${values.relay}/mcp`,
    );
    check(`the relay to "${values.relay}" answers`, relay.out.trim() === "200", `HTTP ${relay.out.trim() || relay.err.trim().slice(-200)}`);
  }

  must("sand stop", sand("stop", name));
  must("sand start", sand("start", name));
  const again = exec("echo ok");
  check("sand exec after start", again.code === 0 && again.out.trim() === "ok", again.code === 0 ? "" : `exit ${again.code}`);

  if (!values.keep) {
    must("sand delete", sand("delete", name));
    created = false;
    check("the sandbox is gone from the list", !sand("list").out.includes(name));
    const sessions = sand("sessions", "list", "--archived", "--json");
    check("the chat session is archived", sessions.code === 0 && sessions.out.includes(name),
      sessions.code === 0 ? "" : `exit ${sessions.code}`);
  }
}

try {
  await main();
} catch (error) {
  check("smoke test", false, error instanceof Error ? error.message : String(error));
} finally {
  if (created && !values.keep) sand("delete", name);
}
console.log(failures === 0 ? "\nsmoke test: all checks pass" : `\nsmoke test: ${failures} check(s) fail`);
process.exit(failures === 0 ? 0 : 1);
