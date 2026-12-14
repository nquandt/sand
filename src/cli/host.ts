/**
 * `sand host enable|disable|status|run`: the local agent (docs/host-agent.md). `enable` registers this computer with
 * the sign-in of the person and installs the service; `run` is the agent (the service starts it).
 */
import { isIPv4 } from "node:net";
import { hostname, homedir, platform as osPlatform, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PROXY_ADDRESS, type DockerBackend } from "../backends/docker.ts";
import { connectSandbox, OMP_SETUP_DONE } from "../client/gateway.ts";
import { ControlClient, type ControlSettings } from "../client/control.ts";
import { deviceEndpoint, ensureLink } from "../client/link.ts";
import { syncMcp } from "../client/mcp-sync.ts";
import { SandError, type SandboxRecord } from "../contract/types.ts";
import type { Engine } from "../engine/engine.ts";
import { VERSION } from "../version.ts";
import { agentKey, bindAgent, forgetComputer, heartbeat, HEARTBEAT_MS, HostAgent, hostDir, hostLog, onHeartbeat, readComputer, watchParent, writeComputer, type ComputerFile } from "../host/agent.ts";
import { HOST_LIMITS, HOST_PIDS, HostOps, imageList } from "../host/ops.ts";
import { waitForRecord } from "../host/record.ts";
import { endpointOfKey, loadHostIroh, signRegistration, type HostIroh } from "../host/protocol.ts";
import { agentArgv, installService, removeService, retireService, serviceInstalled, servicePlan, type ServicePlatform } from "../host/service.ts";
import { defaultLocalCredentials } from "./usage.ts";

export interface HostCommandContext {
  home: string;
  /** The control plane settings of config.json. Null: no control plane. */
  settings: ControlSettings | null;
  /** The client with the Entra sign-in of the person (enable). */
  control: ControlClient | null;
  engine: Engine;
  docker: DockerBackend;
  values: { name?: string; image?: string; json?: boolean; acceptNetworkReach?: boolean; docker?: boolean };
}

/** The platform name of the protocol for this process. Null: no local agent on this platform. */
export function hostPlatform(value: string = osPlatform()): ServicePlatform | null {
  if (value === "win32") return "windows";
  if (value === "darwin" || value === "linux") return value;
  return null;
}

/** The images of `--image` (one or more, separated by commas). */
export function parseImages(value: string | undefined): string[] {
  const list = (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  for (const image of list) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._\/:@-]{0,254}$/.test(image)) throw new SandError("invalid", `--image: "${image}" is not an image name`);
  }
  return list;
}

/**
 * The address of the control plane for the agent: https, or http to this computer only (a local control plane). The
 * token of the computer goes in each heartbeat.
 */
export function agentControlUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SandError("invalid", `the address of the control plane "${value}" is not a URL`);
  }
  // Only a name or an address of this computer: not a name that starts with "127." (http://127.0.0.1.nip.io).
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || (isIPv4(url.hostname) && url.hostname.startsWith("127."));
  if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return value;
  throw new SandError("invalid", `the local agent needs a control plane on https (or http on this computer only), not ${url.protocol}//${url.host}`);
}

/**
 * Why the local agent cannot run on this computer. Null: it can. macOS with Intel: the iroh library has no build for
 * it (docs/host-agent.md, section 10).
 */
export function hostUnsupported(platform: string = osPlatform(), arch: string = process.arch): string | null {
  if (platform === "darwin" && arch === "x64") return "the local agent does not run on macOS with Intel: the iroh library has no build for it. Use a Mac with Apple silicon, Linux or Windows";
  return null;
}

/** What `sand host enable` says after the install, for this platform. */
export function enableNotes(platform: ServicePlatform, user: string): string[] {
  if (platform !== "linux") return [];
  return [
    `Note: on Linux the service runs while ${user} is signed in. To run it at boot with no sign-in (a server), run: loginctl enable-linger ${user}`,
  ];
}

/**
 * What a sandbox of the agent reaches on the network (docs/host-agent.md, section 8.1). `sand host enable` prints it,
 * and the person must accept it.
 */
export function networkReach(docker: boolean): string[] {
  return [
    "The sandboxes that the web app makes on this computer have open network access. A sandbox (its agent, and the",
    "control plane through it) can reach:",
    "  - the internet;",
    "  - the local network of this computer (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, link-local addresses);",
    "  - the services on this computer: through host.docker.internal (Docker Desktop) or the address of the Docker",
    "    bridge (Linux).",
    `Each sandbox has at most ${HOST_LIMITS.cpus} CPUs, ${HOST_LIMITS.memoryMb} MB of memory and ${HOST_PIDS} processes. Its disk has no limit.`,
    ...(docker
      ? ["With --docker, a sandbox can also start containers: each gets 2 CPUs and 4096 MB, and the number of containers has no limit."]
      : ["The sandboxes have no Docker commands (add --docker to give them the Docker broker)."]),
  ];
}

/** The text of the refusal when the person did not accept the network reach. */
export const NETWORK_REACH_REFUSED =
  "the local agent needs your acceptance of the network reach of its sandboxes: answer \"yes\" to the question, or give --accept-network-reach";

/**
 * The acceptance of the network reach (section 8.1): an earlier acceptance in computer.json, `--accept-network-reach`,
 * or "yes" to the question on a terminal. Gives the time of the acceptance; else a SandError, and no registration.
 */
export async function acceptNetworkReach(parts: {
  docker: boolean;
  flag: boolean;
  /** The time of an earlier acceptance (computer.json), if any. */
  accepted?: string;
  tty: boolean;
  ask(question: string): Promise<boolean>;
  print(line: string): void;
  now(): Date;
}): Promise<string> {
  for (const line of networkReach(parts.docker)) parts.print(line);
  if (parts.accepted) return parts.accepted;
  if (parts.flag) return parts.now().toISOString();
  if (!parts.tty) throw new SandError("invalid", NETWORK_REACH_REFUSED);
  if (!(await parts.ask("Do you accept this network reach for the sandboxes of the agent? [y/N] "))) throw new SandError("invalid", NETWORK_REACH_REFUSED);
  return parts.now().toISOString();
}

/** Ask a yes or no question on the terminal. Only "y" or "yes" is yes. */
async function askYes(question: string): Promise<boolean> {
  process.stdout.write(question);
  const input = createInterface({ input: process.stdin, terminal: false });
  try {
    for await (const line of input) return /^\s*y(es)?\s*$/i.test(line);
    return false;
  } finally {
    input.close();
  }
}

/**
 * The broker option of the Docker backend of the agent (`sand host run`): off unless the person gave `--docker` at
 * `sand host enable` (docs/host-agent.md, section 3.3). Undefined: the default of the backend.
 */
export function agentBroker(computer: Pick<ComputerFile, "docker"> | null | undefined): boolean | undefined {
  return computer?.docker === true ? undefined : false;
}

/** The name of a new computer: --name, else the host name. */
export function computerName(value: string | undefined, host: string = hostname()): string {
  const name = (value ?? host).trim();
  if (name.length < 1 || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) throw new SandError("invalid", "--name must be a text of 1 to 64 characters");
  return name;
}

function serviceTarget(_home: string) {
  const user = userInfo();
  const sandHome = process.env.SAND_HOME;
  return {
    argv: agentArgv(process.execPath, Bun.main, sandHome),
    userHome: homedir(),
    user: process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user.username}` : user.username,
    uid: user.uid,
    path: process.env.PATH,
  };
}

export async function hostCommand(sub: string | undefined, context: HostCommandContext): Promise<number> {
  const platform = hostPlatform();
  if (!platform) throw new SandError("unsupported", `the local agent does not run on ${osPlatform()}`);
  if (sub === "enable") return enable(platform, context);
  if (sub === "disable") return disable(platform, context);
  if (sub === "status") return status(platform, context);
  if (sub === "run") return run(platform, context);
  throw new SandError("invalid", 'use "sand host enable", "sand host disable" or "sand host status"');
}

async function enable(platform: ServicePlatform, context: HostCommandContext): Promise<number> {
  const { home, settings, control, values } = context;
  if (!settings || !control) throw new SandError("invalid", 'the local agent needs a control plane: set "control.url" in config.json ("sand config")');
  const unsupported = hostUnsupported();
  if (unsupported) throw new SandError("unsupported", unsupported);
  agentControlUrl(control.url);
  const images = imageList(parseImages(values.image));
  // The agent needs the iroh library and a Docker engine: check both before the registration.
  await loadHostIroh().catch((error: unknown) => {
    throw new SandError("unsupported", `this sand has no iroh library for ${osPlatform()}/${process.arch}: ${error instanceof Error ? error.message : String(error)}`);
  });
  await context.docker.list().catch((error: unknown) => {
    throw new SandError("unsupported", `the local agent needs a running Docker engine: ${error instanceof Error ? error.message : String(error)}`);
  });
  const known = readComputer(home);
  const docker = values.docker === true;
  // The network reach of the sandboxes (section 8.1): the person accepts it before the registration.
  const accepted = await acceptNetworkReach({
    docker,
    flag: values.acceptNetworkReach === true,
    accepted: known?.computer.networkReachAccepted,
    tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: askYes,
    print: (line) => console.log(line),
    now: () => new Date(),
  });
  let computerId = known?.computer.id;
  const good = known ? (await heartbeat(known.computer.control, known.token, { version: VERSION, platform })).kind : null;
  // A revoked computer, or one that the control plane does not know (a restore of its database): register again.
  const gone = good === "revoked" || good === "unknown";
  if (known && !gone && known.computer.control === control.url) {
    // A second enable: keep the registration, take the new image list and the Docker choice.
    writeComputer(home, { ...known.computer, images, docker, networkReachAccepted: accepted });
    console.log(`This computer is registered as "${known.computer.name}" (${known.computer.id}).`);
  } else {
    if (known && !gone) {
      // Another control plane: the old registration ends there too (its token is about to go). Best effort.
      try {
        await new ControlClient({ url: known.computer.control, clientId: "" }, { token: known.token }).revokeOwnComputer();
        console.log(`Revoked the old registration "${known.computer.name}" (${known.computer.id}) at ${known.computer.control}.`);
      } catch (error) {
        console.error(`sand: warning: the old registration "${known.computer.name}" (${known.computer.id}) at ${known.computer.control} stays: ${error instanceof Error ? error.message : String(error)}. Revoke it in Settings of that web app.`);
      }
    }
    if (known) forgetComputer(home);
    const key = agentKey(home);
    const iroh = await loadHostIroh();
    const endpoint = await bindAgent(iroh, key);
    const id = endpoint.id().toString();
    await endpoint.close();
    if (id !== endpointOfKey(key)) throw new SandError("backend", "the endpoint ID of the iroh library is not the public key of the agent key");
    // The proof of the key (section 4.4): the challenge of the control plane, signed with the agent key.
    const challenge = await control.computerChallenge();
    const answer = await control.registerComputer({
      name: computerName(values.name),
      endpoint: id,
      platform,
      version: VERSION,
      challenge,
      signature: signRegistration(key, challenge, id),
    });
    computerId = answer.computer.id;
    writeComputer(
      home,
      { id: answer.computer.id, name: answer.computer.name, control: control.url, controlEndpoint: answer.controlEndpoint, images, docker, networkReachAccepted: accepted },
      answer.token,
    );
    console.log(`Registered this computer as "${answer.computer.name}" (${answer.computer.id}).`);
  }
  const plan = servicePlan(platform, serviceTarget(home));
  await installService(plan);
  console.log(`The local agent runs as a service of ${userInfo().username} and starts at each sign-in. Its log: ${join(hostDir(home), "host.log")}`);
  console.log(`The web app can now make Docker sandboxes on this computer (${computerId}). Stop it with "sand host disable".`);
  for (const note of enableNotes(platform, userInfo().username)) console.log(note);
  return 0;
}

/**
 * The steps of `sand host disable` (docs/host-agent.md, section 4.5): stop the service (and thus the agent), stop the
 * sandboxes of the agent (as a revoke does: the control plane must not reach them through `sand-link`), revoke the
 * computer with its token, and delete the files. A failed revoke does not stop the others.
 */
export async function disableSteps(parts: {
  removeService(): Promise<void>;
  stopAll(): Promise<string[]>;
  revoke(): Promise<void>;
  forget(): void;
  log(line: string): void;
  warn(line: string): void;
}): Promise<string[]> {
  await parts.removeService();
  const stopped = await parts.stopAll().catch((error: unknown) => {
    parts.warn(`the stop of the sandboxes of the agent failed: ${error instanceof Error ? error.message : String(error)}. Stop them with "sand stop".`);
    return [] as string[];
  });
  if (stopped.length > 0) parts.log(`Stopped the sandboxes of the agent: ${stopped.join(", ")}.`);
  await parts.revoke().catch((error: unknown) => {
    if (!(error instanceof SandError)) throw error;
    parts.warn(`the control plane did not revoke this computer: ${error.message}. Revoke it in Settings of the web app.`);
  });
  parts.forget();
  return stopped;
}

/** HostOps that only stop (a revoke, a disable, an unknown computer): no Docker check, no connect, no report. */
function stopOnlyOps(engine: Engine, computer: ComputerFile, platform: ServicePlatform, log: (line: string) => void): HostOps {
  return new HostOps({
    engine, computerId: computer.id, images: computer.images, version: VERSION, platform,
    docker: async () => "ok", connect: async () => null, report: async () => {}, checkRepository: async () => { throw new Error("the agent stops"); }, log,
  });
}

async function disable(platform: ServicePlatform, context: HostCommandContext): Promise<number> {
  const { home, engine } = context;
  const known = readComputer(home);
  const warn = (line: string) => console.error(`sand: warning: ${line}`);
  await disableSteps({
    removeService: () => removeService(servicePlan(platform, serviceTarget(home))),
    stopAll: async () => (known ? stopOnlyOps(engine, known.computer, platform, warn).stopAll() : []),
    revoke: async () => {
      if (known) await new ControlClient({ url: known.computer.control, clientId: "" }, { token: known.token }).revokeOwnComputer();
    },
    forget: () => forgetComputer(home),
    log: (line) => console.log(line),
    warn,
  });
  console.log("The local agent is off, and this computer is not registered. The sandboxes of the agent are stopped; their workspaces stay on this computer (\"sand list\", \"sand delete\").");
  return 0;
}

async function status(platform: ServicePlatform, context: HostCommandContext): Promise<number> {
  const known = readComputer(context.home);
  const installed = await serviceInstalled(servicePlan(platform, serviceTarget(context.home)));
  const reach = known ? await heartbeat(known.computer.control, known.token, { version: VERSION, platform }) : null;
  const facts = {
    registered: known !== null,
    computer: known ? { id: known.computer.id, name: known.computer.name, control: known.computer.control, images: known.computer.images } : null,
    service: installed,
    controlPlane: reach ? reach.kind : null,
  };
  if (context.values.json) console.log(JSON.stringify(facts, null, 2));
  else if (!known) console.log(`The local agent is off: this computer is not registered. Turn it on with "sand host enable".${installed ? " (A service is installed: run \"sand host disable\".)" : ""}`);
  else {
    console.log(`Computer: ${known.computer.name} (${known.computer.id}), control plane ${known.computer.control}`);
    console.log(`Images: ${known.computer.images.join(", ")}`);
    console.log(`Service: ${installed ? "installed" : "not installed (run \"sand host enable\")"}`);
    console.log(`Control plane: ${statusText(reach)}`);
  }
  return 0;
}

/** The state of the control plane for `sand host status`. */
export function statusText(reach: Awaited<ReturnType<typeof heartbeat>> | null): string {
  if (!reach) return "?";
  if (reach.kind === "ok") return "reached";
  if (reach.kind === "revoked") return "revoked this computer";
  if (reach.kind === "unknown") return "does not know this computer (for example after a restore of its database): run \"sand host enable\" again";
  return `not reached (${reach.reason})`;
}

/**
 * The steps of the agent after a revoke (docs/host-agent.md, section 4.5): stop its sandboxes (the control plane
 * revoked their tokens; their workspaces stay), take the service out, delete the token, the record and the key.
 */
export async function revokedSteps(parts: { stopAll(): Promise<string[]>; retire(): Promise<void>; forget(): void; log(line: string): void }): Promise<void> {
  const stopped = await parts.stopAll().catch((error: unknown) => {
    parts.log(`the stop of the sandboxes failed: ${error instanceof Error ? error.message : String(error)}`);
    return [] as string[];
  });
  if (stopped.length > 0) parts.log(`stopped the sandboxes ${stopped.join(", ")}`);
  await parts.retire().catch((error: unknown) => parts.log(`the service was not removed: ${error instanceof Error ? error.message : String(error)}`));
  parts.forget();
}

/**
 * The control plane does not know this computer (a 401 with the code computer_unknown, for example after a restore of
 * its database): stop the sandboxes of the agent, keep the key and the files (no revoke is known), and tell the person
 * to run `sand host enable` again (docs/host-agent.md, section 4.5).
 */
export async function unknownSteps(parts: { stopAll(): Promise<string[]>; log(line: string): void }): Promise<void> {
  const stopped = await parts.stopAll().catch((error: unknown) => {
    parts.log(`the stop of the sandboxes failed: ${error instanceof Error ? error.message : String(error)}`);
    return [] as string[];
  });
  if (stopped.length > 0) parts.log(`stopped the sandboxes ${stopped.join(", ")}`);
  parts.log('the control plane does not know this computer (for example after a restore of its database). The files stay. Run "sand host enable" again; the agent stops');
}

/** The agent: the service runs this. Exit code 0 after a revoke (the service does not start it again). */
async function run(platform: ServicePlatform, context: HostCommandContext, load: () => Promise<HostIroh> = loadHostIroh): Promise<number> {
  const { home, engine, docker } = context;
  const log = hostLog(home);
  const known = readComputer(home);
  if (!known) {
    log("this computer is not registered; run \"sand host enable\"");
    console.error('sand: invalid: this computer is not registered; run "sand host enable"');
    return 0;
  }
  let { computer } = known;
  if (!computer.networkReachAccepted) {
    log("the network reach of the sandboxes is not accepted; run \"sand host enable\"");
    console.error('sand: invalid: the network reach of the sandboxes is not accepted; run "sand host enable"');
    return 0;
  }
  const facts = { version: VERSION, platform };
  const first = await heartbeat(computer.control, known.token, facts);
  if (first.kind === "revoked") {
    const ops = stopOnlyOps(engine, computer, platform, log);
    await revokedSteps({ stopAll: () => ops.stopAll(), retire: () => retireService(servicePlan(platform, serviceTarget(home))), forget: () => forgetComputer(home), log });
    log("the control plane revoked this computer; the agent stops");
    return 0;
  }
  if (first.kind === "unknown") {
    await unknownSteps({ stopAll: () => stopOnlyOps(engine, computer, platform, log).stopAll(), log });
    return 0;
  }
  if (first.kind === "ok" && first.controlEndpoint && first.controlEndpoint !== computer.controlEndpoint) {
    computer = { ...computer, controlEndpoint: first.controlEndpoint };
    writeComputer(home, computer);
  }
  let blocked: string | null = null;
  if (first.kind === "unauthorized") {
    log(`the control plane did not take the token (${first.reason}); no operation until a heartbeat succeeds`);
    blocked = `the control plane did not take the token of this computer at the last heartbeat (${first.reason})`;
  }
  const control = new ControlClient({ url: computer.control, clientId: "" }, { token: known.token });
  const linkOf = async (): Promise<string[]> => {
    const ids = [await deviceEndpoint(home), await control.linkEndpoint().catch(() => null)];
    return ids.filter((id): id is string => id !== null);
  };
  const ops = new HostOps({
    engine,
    computerId: computer.id,
    checkRepository: (repo) => control.checkRepository(repo),
    objectsOf: (sandboxId) => docker.objectsOf(sandboxId),
    log,
    images: computer.images,
    credentials: defaultLocalCredentials(computer.control),
    version: VERSION,
    platform,
    docker: () => docker.list().then(() => "ok" as const, () => "unavailable" as const),
    connect: async (record: SandboxRecord) => {
      const placement = engine.get(record.id).placement;
      const proxy = placement?.backend === "docker"
        ? {
            outside: record.spec.credentials === "outside",
            proxy: {
              url: PROXY_ADDRESS,
              held: () => docker.requestRules.held!(placement),
              setRules: (rules: Parameters<DockerBackend["setLocalRules"]>[1], target: string | null, allowHosts?: readonly string[]) =>
                docker.setLocalRules(placement, rules, target, allowHosts),
            },
          }
        : {};
      const link = await connectSandbox(engine, control, record, proxy);
      engine.setGateway(record.id, control.url);
      // No environment of the computer: the control plane must not get a value of this computer into a sandbox.
      await syncMcp(engine, record.id, { gateways: link.mcp ?? { base: null, relays: [] }, env: {} }).catch((error: unknown) =>
        log(`the MCP settings of ${record.id} were not written: ${error instanceof Error ? error.message : String(error)}`));
      if (record.spec.harness === "omp") await engine.exec(record.id, { argv: ["sh", "-c", OMP_SETUP_DONE], cwd: "/tmp" });
      return ensureLink(engine, record.id, await linkOf());
    },
    published: async (endpoint: string) => {
      if (!(await waitForRecord(endpoint))) log(`the pkarr relay of n0 has no address record of ${endpoint} after 20 s; the control plane may not reach the sandbox`);
    },
    report: async (record: SandboxRecord, endpoint?: string | null) => {
      // The control plane takes only the state, the endpoint (one time) and the credentials from the agent.
      await control.putSandbox(record.id, {
        state: record.state,
        ...(endpoint !== undefined ? { endpoint } : {}),
        ...(record.spec.credentials ? { credentials: record.spec.credentials } : {}),
      });
    },
  });
  const iroh = await load();
  const endpoint = await bindAgent(iroh, agentKey(home));
  // The control plane dials the endpoint ID: the address lookup needs the home relay first.
  await endpoint.online();
  let stopping = false;
  const stop = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    log(reason);
    clearInterval(timer);
    parent?.cancel();
    await endpoint.close().catch(() => {});
  };
  let revoking = false;
  /** A revoke (the dial `revoked` or a 401 at the heartbeat): section 4.5. */
  const revoke = async () => {
    if (revoking) return;
    revoking = true;
    await revokedSteps({
      stopAll: () => ops.stopAll(),
      retire: () => retireService(servicePlan(platform, serviceTarget(home))),
      forget: () => forgetComputer(home),
      log,
    });
    await stop("the control plane revoked this computer; the agent stops");
  };
  const agent = new HostAgent({
    ops,
    computerId: () => computer.id,
    controlEndpoint: () => computer.controlEndpoint,
    revoked: revoke,
    blocked: () => blocked,
    log,
  });
  const timer = setInterval(() => {
    void heartbeat(computer.control, known.token, facts).then((result) =>
      onHeartbeat(result, computer, {
        revoke,
        unknown: async () => {
          await unknownSteps({ stopAll: () => ops.stopAll(), log });
          await stop("the agent stops: the control plane does not know this computer");
        },
        block: (reason) => {
          if (blocked && !reason) log("the heartbeat succeeds again; the agent takes operations again");
          blocked = reason;
        },
        endpoint: (id) => {
          computer = { ...computer, controlEndpoint: id };
          writeComputer(home, computer);
          log(`the control plane has a new host endpoint: ${id}`);
        },
        log,
      }));
  }, HEARTBEAT_MS);
  // Windows: `schtasks /End` ends conhost.exe, not the agent (src/host/agent.ts, watchParent).
  const parent = platform === "windows" ? watchParent(process.ppid, () => void stop("the parent process (conhost.exe) ended; the agent stops")) : null;
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void stop(`stopped by ${signal}`));
  log(`the agent of "${computer.name}" (${computer.id}) runs; endpoint ${endpoint.id().toString()}, sand ${VERSION}`);
  await agent.listen(endpoint);
  return 0;
}
