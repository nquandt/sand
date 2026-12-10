import type {
  Backend,
  BackendCapabilities,
  CreateRequest,
  DockerHosts,
  InteractiveRequest,
  LocalCommand,
  PlacementInfo,
  PlacementState,
  RequestRule,
  RequestRules,
} from "../contract/backend.ts";
import {
  SandError,
  STATE_DIR,
  WORKSPACE_DIR,
  type ExecRequest,
  type ExecResult,
  type Placement,
  type ResourceLimits,
} from "../contract/types.ts";

import {
  AzureApi,
  AzureApiError,
  type AzureEgressPolicy,
  type AzureHeaderOperation,
  type AzureSandbox,
  type AzureSettings,
  type ShellResult,
} from "./azure-api.ts";
import { runTerminal } from "./azure-terminal.ts";
import { dialExec } from "./azure-stream.ts";

export type { AzureSettings } from "./azure-api.ts";

const LABEL_SANDBOX = "sand.sandbox";
const LABEL_NAME = "sand.name";
const LABEL_GENERATION = "sand.generation";
/** The egress mode of the spec ("open" or "deny"). A change of the rules keeps it. */
const LABEL_EGRESS = "sand.egress";
/** On a Docker host sandbox (docs/docker-design.md, section 4): the agent sandbox. Not `sand.sandbox`: `list` skips it. */
const LABEL_DOCKER_HOST = "sand.docker-host";
/** On a Docker host sandbox: the owner of the agent sandbox, for the idle check after a restart of the control plane. */
const LABEL_OWNER = "sand.owner";
/** The byte bridge in the Docker host (images/base, src/docker-host/dial.ts). */
const DIAL_COMMAND = "/usr/local/bin/sand-docker-dial";

/** Disk image for a sandbox with no image in the configuration: the sand base image. */
export const DEFAULT_AZURE_IMAGE = "sand-base";

/** A command line longer than this goes to the sandbox as a file. */
const MAX_INLINE_SCRIPT = 6000;

/**
 * Folder for uploads. The file API of Azure writes as root, but commands can
 * run as a different user. That user owns this folder, thus it can read and
 * remove the uploads.
 */
const STAGE_DIR = "/tmp/sand-stage";
const MAKE_STAGE = `mkdir -p -m 700 ${STAGE_DIR}`;

/** How long a new or started sandbox can take to get to the "Running" state. */
const READY_TIMEOUT_MS = 180_000;
/** A start reads the state again after this time (see `start`). */
const START_SETTLE_MS = 500;
/** The number of start attempts before a sandbox that does not stay running is an error. */
const START_ATTEMPTS = 3;

/**
 * A new egress rule applies about 1 to 3 seconds after the API accepted it.
 * The API cannot tell when, thus the backend waits this time.
 */
const RULE_SETTLE_MS = 4000;

export interface AzureBackendOptions {
  /** Where the sandboxes are. No value has a default, thus no code holds a tenant. */
  settings?: Partial<AzureSettings>;
  /** Seconds with no activity before Azure stops the sandbox. Default: 900. */
  autoSuspendSeconds?: number;
  /** Gives the token for the Azure API. Default: the sign-in of the engineer. */
  token?: (fresh: boolean) => Promise<string>;
  /** The time to wait after a change of the request rules. Default: 4000 ms. For tests. */
  ruleSettleMs?: number;
  /** The time that a started sandbox must stay running before `start` reads its state again. Default: 500 ms. For tests. */
  startSettleMs?: number;
  /**
   * The VNet connection of the sandbox group (a `Microsoft.App/sandboxGroups/vnetConnections` resource) for the new
   * sandboxes and Docker hosts (the manifest field `customerVnetConnectionName`). Default: SAND_AZURE_VNET_CONNECTION.
   * Not there: no VNet. The sandboxes in it reach the relay of the Docker tunnel (docs/docker-design.md, "Slice 3").
   */
  vnetConnection?: string;
}

const encoder = new TextEncoder();
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * Cloud sandboxes on Azure Container Apps Sandboxes (one microVM for each sandbox).
 *
 * The backend calls the REST API of Azure directly (see azure-api.ts). The
 * Entra login of the engineer is the identity, thus the backend holds no secrets.
 *
 * Differences from the Docker backend:
 * - /workspace and /state are folders on the root disk. A stop keeps the disk
 *   and the memory. A delete removes all data.
 * - Azure does not let the caller select between "stop" and "suspend", thus
 *   the suspend capability is off. A stop keeps the processes if Azure can
 *   keep the memory.
 * - Azure stops a sandbox that has no activity. `start` resumes it.
 */
/**
 * The size of an Azure sandbox. The service allows a CPU of n x 250m (0.25 to 16 cores), at most 2 GiB of memory and
 * 20 GiB of disk for each core. With no limits: 2 cores, 4 GiB and 20 GiB (a sandbox made before the control plane
 * default AZURE_AGENT_DEFAULT_LIMITS, or with no control plane); below 2 cores, the memory and disk defaults follow the
 * CPU, because the service refuses the full defaults. An explicit value that the service would refuse is an error
 * here, with the rule in the message.
 */
export function azureResources(limits: ResourceLimits | undefined): { cpu: string; memory: string; disk: string } {
  const cpus = limits?.cpus ?? 2;
  const milli = Math.round(cpus * 1000);
  if (milli < 250 || milli > 16_000 || milli % 250 !== 0) {
    throw new SandError("invalid", `the azure backend needs a CPU of 0.25 to 16 cores in steps of 0.25 (given: ${cpus})`);
  }
  const maxMemoryMb = (milli / 1000) * 2048;
  const maxDiskGb = (milli / 1000) * 20;
  const memoryMb = limits?.memoryMb ?? Math.min(4096, maxMemoryMb);
  const diskGb = limits?.diskGb ?? Math.min(20, maxDiskGb);
  if (memoryMb > maxMemoryMb) {
    throw new SandError("invalid", `the azure backend allows at most ${maxMemoryMb} MiB of memory for ${cpus} cores (given: ${memoryMb})`);
  }
  if (diskGb > maxDiskGb) {
    throw new SandError("invalid", `the azure backend allows at most ${maxDiskGb} GiB of disk for ${cpus} cores (given: ${diskGb})`);
  }
  return { cpu: `${milli}m`, memory: `${memoryMb}Mi`, disk: `${Math.round(diskGb * 1024)}Mi` };
}

/**
 * The size of a new Azure agent sandbox of a control plane when the request gives no limits (docs/docker-design.md,
 * section 6 and "Slice 5: decisions"): the containers run on the Docker host, which has its own size, thus the agent
 * sandbox needs less. The control plane keeps these limits in the kept spec of the sandbox, so a roll or new compute
 * keeps the size. A sandbox with no kept limits (made before this default) keeps the default of `azureResources`
 * (2 cores, 4 GiB, 20 GiB) on new compute: it does not shrink.
 */
export const AZURE_AGENT_DEFAULT_LIMITS: Readonly<Required<ResourceLimits>> = { cpus: 1, memoryMb: 2048, diskGb: 20 };

export class AzureBackend implements Backend {
  readonly kind = "azure" as const;
  readonly capabilities: BackendCapabilities = { suspend: false, interactive: true };

  /**
   * The egress proxy of Azure applies the rules outside the sandbox. It reads
   * HTTPS requests only if the sandbox was made with an inspection mode other
   * than "None". Thus `create` uses "Partial" (or "Full" for the "deny" mode).
   */
  readonly requestRules: RequestRules = {
    forwardHeaders: { host: "x-ms-adc-original-host", target: "x-ms-adc-original-target" },
    setRules: (placement, rules, allowHosts) => this.setRules(placement, rules, allowHosts),
  };

  /**
   * The Docker host sandboxes (docs/docker-design.md, section 4): one Azure sandbox for each agent sandbox, with root
   * dockerd and the broker. It has no port and no request rules (no token). The control plane reaches it only through
   * the exec stream of the API, which runs sand-docker-dial.
   */
  readonly dockerHosts: DockerHosts = {
    create: async (request) => {
      const egress = request.egress.mode;
      if (egress === "allow-list") throw new SandError("unsupported", "the azure backend does not have egress allow lists at this time");
      const manifest = {
        sourcesRef: await this.diskFor(request.image),
        resources: azureResources(request.limits),
        // A backstop: the control plane stops an idle Docker host itself, and keeps a used one alive.
        lifecycle: { autoSuspendPolicy: { enabled: true, interval: this.options.autoSuspendSeconds ?? 900, mode: "Memory" } },
        environment: {},
        ...this.vnet(),
        egressPolicy: basePolicy(egress),
        labels: {
          [LABEL_EGRESS]: egress,
          [LABEL_DOCKER_HOST]: request.sandboxId,
          [LABEL_OWNER]: request.userId,
          [LABEL_NAME]: `${request.name}-docker`,
          [LABEL_GENERATION]: "0",
        },
      };
      return this.apply(manifest, 0);
    },
    dial: async (placement, target) => {
      const { url, token: bearer } = await this.api.terminal(placement.ref);
      return dialExec({
        url,
        token: bearer,
        command: DIAL_COMMAND,
        start: {
          port: target.port,
          sandbox: target.sandboxId,
          egress: target.egress,
          cpus: target.cpus,
          memoryMb: target.memoryMb,
          ...(target.container ? { container: target.container } : {}),
          ...(target.buildkitImage ? { buildkitImage: target.buildkitImage } : {}),
        },
        // An open item (docs/docker-design.md, "Slice 4: decisions"): the exec stream with no TTY is not tested on Azure.
        tty: process.env.SAND_DOCKER_DIAL_TTY === "1",
      });
    },
    list: async () =>
      (await this.api.list())
        .filter((sandbox) => sandbox.labels?.[LABEL_DOCKER_HOST])
        .map((sandbox) => ({
          placement: { backend: "azure" as const, ref: sandbox.id, generation: 0 },
          sandboxId: sandbox.labels![LABEL_DOCKER_HOST]!,
          userId: sandbox.labels?.[LABEL_OWNER] ?? "",
          state: azureState(sandbox.state),
        })),
  };

  private readonly api: AzureApi;
  private readonly options: AzureBackendOptions;

  constructor(options: AzureBackendOptions = {}) {
    this.options = options;
    this.api = new AzureApi(() => this.settings(), undefined, options.token);
  }

  async create(request: CreateRequest): Promise<Placement> {
    const { spec, sandboxId, generation } = request;
    const egress = spec.egress?.mode ?? "open";
    if (egress === "allow-list") {
      throw new SandError("unsupported", "the azure backend does not have egress allow lists at this time");
    }
    const resources = azureResources(spec.limits);
    const manifest = {
      sourcesRef: await this.diskFor(spec.image),
      resources,
      lifecycle: {
        autoSuspendPolicy: {
          enabled: true,
          interval: this.options.autoSuspendSeconds ?? 900,
          mode: "Memory",
        },
      },
      environment: spec.env ?? {},
      ...this.vnet(),
      egressPolicy: basePolicy(egress),
      labels: {
        ...spec.labels,
        [LABEL_EGRESS]: egress,
        [LABEL_SANDBOX]: sandboxId,
        [LABEL_NAME]: spec.name,
        [LABEL_GENERATION]: String(generation),
      },
    };

    return this.apply(manifest, generation);
  }

  /** The VNet connection of new compute, or none. */
  private vnetConnection(): string | undefined {
    return this.options.vnetConnection ?? (process.env.SAND_AZURE_VNET_CONNECTION || undefined);
  }

  /** The manifest field of the VNet connection (nothing with no connection). */
  private vnet(): { customerVnetConnectionName?: string } {
    const name = this.vnetConnection();
    return name ? { customerVnetConnectionName: name } : {};
  }

  /** True if all the location values are available. */
  configured(): boolean {
    try {
      this.settings();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Replace the egress rules of the sandbox. The default action and the inspection mode stay. In the mode "deny", each
   * of `allowHosts` gets an `Allow` rule after the other rules (the mode "open" lets them out already, and its
   * "Partial" inspection refuses `Allow` rules).
   */
  private async setRules(placement: Placement, rules: RequestRule[], allowHosts: readonly string[] = []): Promise<void> {
    const sandbox = await this.api.get(placement.ref);
    if (!sandbox) throw new SandError("not_found", `no azure sandbox "${placement.ref}"`);
    const deny = sandbox.labels?.[LABEL_EGRESS] === "deny";
    const policy: AzureEgressPolicy = {
      ...basePolicy(deny ? "deny" : "open"),
      rules: [
        ...rules.map((rule, index) => toAzureRule(rule, index)),
        ...(deny ? allowHosts.map((host, index) => ({ name: `sand-${rules.length + index + 1}`, match: { host }, action: { type: "Allow" as const } })) : []),
      ],
    };
    await this.api.setEgress(placement.ref, policy);
    await Bun.sleep(this.options.ruleSettleMs ?? RULE_SETTLE_MS);
  }

  private async apply(manifest: object, generation: number): Promise<Placement> {
    const made = await this.api.create(manifest);
    const ref = made.id;
    if (!ref || !UUID.test(ref)) throw new SandError("backend", "azure gave no sandbox ID for the new sandbox");

    const network = (manifest as { customerVnetConnectionName?: string }).customerVnetConnectionName;
    // The VNet connection goes with the placement (src/control/docker-host.ts, networkOf); not a field of the contract.
    const placement: Placement & { network?: string } = { backend: "azure", ref, generation, ...(network ? { network } : {}) };
    try {
      await this.waitFor(ref, true);
      const prepared = await this.runScript(
        placement,
        `mkdir -p ${quote(WORKSPACE_DIR)} ${quote(STATE_DIR)} && ${MAKE_STAGE}`,
      );
      if (prepared.exitCode !== 0) throw scriptError("the creation of /workspace and /state", prepared);
    } catch (error) {
      await this.api.remove(ref).catch(() => {});
      throw error;
    }
    return placement;
  }

  /** Wait until the sandbox is in the "Running" state (or is not, if `running` is false). */
  private async waitFor(ref: string, running: boolean): Promise<void> {
    const end = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      const sandbox = await this.api.get(ref);
      if (!sandbox) throw new SandError("not_found", `no azure sandbox "${ref}"`);
      const state = azureState(sandbox.state);
      // A stop is complete at "stopped", not at a state between (for example "stopping").
      if (state === (running ? "running" : "stopped")) return;
      if (state === "failed") throw new SandError("backend", `the azure sandbox "${ref}" is in the "${sandbox.state}" state`);
      if (Date.now() > end) {
        throw new SandError("backend", `the azure sandbox "${ref}" stays in the "${sandbox.state}" state`);
      }
      await Bun.sleep(1000);
    }
  }

  async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    await this.mustBeRunning(placement);
    const stdinPath = request.stdin ? `${STAGE_DIR}/stdin-${token()}` : null;
    if (stdinPath && request.stdin) await this.upload(placement, stdinPath, request.stdin);

    // The exec API of Azure returns text. The script sends stdout and stderr
    // as base64, thus the bytes are exact. The command writes to files, thus a
    // background process does not keep the call open.
    const exports = Object.entries(request.env ?? {})
      .map(([key, value]) => `export ${key}=${quote(value)}; `)
      .join("");
    const command = request.argv.map(quote).join(" ");
    const script = [
      `o=$(mktemp); e=$(mktemp)`,
      `( cd ${quote(request.cwd ?? WORKSPACE_DIR)} && ${exports}exec ${command} ) >"$o" 2>"$e" <${stdinPath ? quote(stdinPath) : "/dev/null"}`,
      `c=$?`,
      `base64 <"$o" | tr -d '\\n'; echo`,
      `base64 <"$e" | tr -d '\\n'; echo`,
      `echo "$c"`,
      `rm -f "$o" "$e"${stdinPath ? ` ${quote(stdinPath)}` : ""}`,
    ].join("\n");

    const result = await this.runScript(placement, script, request.timeoutMs);
    const lines = result.stdout.split("\n").map((line) => line.trim());
    const exitCode = Number.parseInt(lines[2] ?? "", 10);
    if (result.exitCode !== 0 || Number.isNaN(exitCode)) throw scriptError("a command", result);
    return {
      exitCode,
      stdout: new Uint8Array(Buffer.from(lines[0] ?? "", "base64")),
      stderr: new Uint8Array(Buffer.from(lines[1] ?? "", "base64")),
    };
  }

  async putFile(placement: Placement, path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    await this.mustBeRunning(placement);
    const temp = `${STAGE_DIR}/put-${token()}`;
    await this.upload(placement, temp, data);
    // A copy, not a move: the new file gets the user of the command as its owner.
    const script = `mkdir -p "$(dirname ${quote(path)})" && cat ${quote(temp)} >${quote(path)} && chmod ${mode.toString(8)} ${quote(path)}; c=$?; rm -f ${quote(temp)}; exit $c`;
    const result = await this.runScript(placement, script);
    if (result.exitCode !== 0) throw scriptError(`the write of "${path}"`, result);
  }

  async getFile(placement: Placement, path: string): Promise<Uint8Array> {
    await this.mustBeRunning(placement);
    const data = await this.api.readFile(placement.ref, path);
    if (!data) throw new SandError("not_found", `cannot read "${path}": no such file`);
    return data;
  }

  async stop(placement: Placement): Promise<void> {
    // Azure can stop a sandbox by itself, thus "already stopped" is not an error.
    const info = await this.inspect(placement);
    if (info?.state === "stopped") return;
    if (info?.state === "stopping") return this.waitFor(placement.ref, false);
    await this.api.stop(placement.ref).catch(ignoreConflict);
    await this.waitFor(placement.ref, false);
  }

  /**
   * Azure starts a stopped sandbox when a request comes, thus "already running" is not an error. Azure can also
   * stop a sandbox at the time of the start (its idle stop): thus the start reads the state again at the end, and
   * resumes one more time if the sandbox is not running.
   */
  async start(placement: Placement): Promise<void> {
    for (let attempt = 0; attempt < START_ATTEMPTS; attempt++) {
      const info = await this.inspect(placement);
      if (!info) throw new SandError("not_found", `no azure sandbox "${placement.ref}"`);
      if (info.state === "running" && attempt > 0) return;
      if (info.state === "failed") throw new SandError("backend", `the azure sandbox "${placement.ref}" is in the "${info.detail ?? "Failed"}" state`);
      if (info.state === "stopping") await this.waitFor(placement.ref, false);
      if (info.state !== "running" && info.state !== "starting") await this.api.resume(placement.ref).catch(ignoreConflict);
      await this.waitFor(placement.ref, true);
      // The check after the wait: a sandbox that stays running for this time is started.
      await Bun.sleep(this.options.startSettleMs ?? START_SETTLE_MS);
    }
    const info = await this.inspect(placement);
    if (info?.state === "running") return;
    throw new SandError("backend", `the azure sandbox "${placement.ref}" does not stay running: it is in the "${info?.detail ?? "unknown"}" state`);
  }

  async suspend(_placement: Placement): Promise<void> {
    throw new SandError("unsupported", 'the azure backend has no suspend: use "stop", which keeps the disk');
  }

  async resume(_placement: Placement): Promise<void> {
    throw new SandError("unsupported", 'the azure backend has no resume: use "start"');
  }

  async remove(placement: Placement, options: { keepState: boolean; sandboxId?: string }): Promise<void> {
    if (options.keepState) {
      throw new SandError("unsupported", "the azure backend cannot keep the data of a sandbox that it removes");
    }
    await this.api.remove(placement.ref);
  }

  async inspect(placement: Placement): Promise<PlacementInfo | null> {
    const sandbox = await this.api.get(placement.ref);
    return sandbox ? toInfo(sandbox) : null;
  }

  async list(): Promise<PlacementInfo[]> {
    return (await this.api.list()).filter((sandbox) => sandbox.labels?.[LABEL_SANDBOX]).map(toInfo);
  }

  async interactive(placement: Placement, request: InteractiveRequest): Promise<LocalCommand> {
    await this.mustBeRunning(placement);
    const shell = `command -v bash >/dev/null 2>&1 && exec bash -l; exec sh -l`;
    const command = request.argv?.length ? `exec ${request.argv.map(quote).join(" ")}` : shell;
    // The terminal of Azure takes the path of one program, with no arguments.
    // Thus the command goes to a script in the sandbox that only the owner can
    // read. The environment values are in the script, not in the local
    // argument list. The script removes itself when it starts.
    const label = (request.argv?.[0] ?? "shell").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40);
    const file = `/tmp/sand-run-${token()}-${label}`;
    const exports = Object.entries(request.env ?? {})
      .map(([key, value]) => `export ${key}=${quote(value)}\n`)
      .join("");
    // The terminal of Azure runs as root. The owner of the script is the user
    // of the image, thus the script changes to that user first.
    const toOwner =
      `owner=$(stat -c %U "$0" 2>/dev/null)\n` +
      `if [ "$(id -u)" = 0 ] && [ -n "$owner" ] && [ "$owner" != root ] && command -v runuser >/dev/null 2>&1; then\n` +
      `  exec runuser -u "$owner" -- "$0"\nfi\n`;
    const script = `#!/bin/sh\n${toOwner}rm -f "$0"\n${exports}cd ${quote(request.cwd ?? WORKSPACE_DIR)} || exit 1\n${command}\n`;
    await this.putFile(placement, file, encoder.encode(script), 0o700);
    const { url, token: bearer } = await this.api.terminal(placement.ref);
    return {
      // `run` opens the terminal in this process. `argv` only tells what runs.
      argv: ["sand", "azure-terminal", placement.ref, file],
      run: () => runTerminal({ url, token: bearer, command: file }),
    };
  }

  /**
   * The image is the ID of a private disk image, the name of a private disk
   * image of the sandbox group, or the name of a public disk image.
   */
  private async diskFor(image: string): Promise<{ diskImage: { id: string } | { name: string; isPublic: true } }> {
    if (UUID.test(image)) return { diskImage: { id: image } };
    // More than one disk image can have the name: an old one stays while a sandbox uses it. The newest is correct.
    const found = (await this.api.disks())
      .filter((disk) => disk.name === image && disk.status?.state === "Ready")
      .sort((left, right) => (right.status?.createdAt ?? "").localeCompare(left.status?.createdAt ?? ""))[0];
    return { diskImage: found ? { id: found.id } : { name: image, isPublic: true } };
  }

  private settings(): AzureSettings {
    const given = this.options.settings ?? {};
    const settings = {
      subscription: process.env.SAND_AZURE_SUBSCRIPTION ?? given.subscription,
      resourceGroup: process.env.SAND_AZURE_RESOURCE_GROUP ?? given.resourceGroup,
      group: process.env.SAND_AZURE_GROUP ?? given.group,
      region: process.env.SAND_AZURE_REGION ?? given.region,
    };
    const missing = Object.entries(settings)
      .filter(([, value]) => !value)
      .map(([key]) => key);
    if (missing.length > 0) {
      throw new SandError(
        "invalid",
        `the azure backend has no value for: ${missing.join(", ")}. Set "azure" in config.json or the SAND_AZURE_* variables`,
      );
    }
    return settings as AzureSettings;
  }

  /** Run a shell script in the sandbox. The output is text. */
  private async runScript(placement: Placement, script: string, timeoutMs?: number): Promise<ShellResult> {
    let command: string;
    const encoded = Buffer.from(script).toString("base64");
    if (encoded.length <= MAX_INLINE_SCRIPT) {
      // Base64 keeps the script safe from all quote rules.
      command = `echo ${encoded} | base64 -d | sh`;
    } else {
      const file = `${STAGE_DIR}/script-${token()}`;
      await this.upload(placement, file, encoder.encode(script));
      command = `sh ${file}; c=$?; rm -f ${file}; exit $c`;
    }
    return this.api.shell(placement.ref, command, timeoutMs);
  }

  private async upload(placement: Placement, path: string, data: Uint8Array): Promise<void> {
    if (await this.api.writeFile(placement.ref, path, data)) return;
    // The folder is gone if the system cleaned /tmp. Make it and try one more time.
    await this.api.shell(placement.ref, MAKE_STAGE);
    if (!(await this.api.writeFile(placement.ref, path, data))) {
      throw new SandError("backend", `azure: cannot write the file "${path}" in the sandbox`);
    }
  }

  private async mustBeRunning(placement: Placement): Promise<void> {
    const info = await this.inspect(placement);
    if (!info) throw new SandError("not_found", `no azure sandbox "${placement.ref}"`);
    if (info.state !== "running") {
      const raw = info.detail && info.detail.toLowerCase() !== info.state ? ` (Azure: ${info.detail})` : "";
      throw new SandError("bad_state", `the azure sandbox "${placement.ref}" is ${info.state}${raw}`);
    }
  }
}

/**
 * The policy with no rules. "Partial" reads only the hosts that have a rule, and it
 * refuses Allow rules. The "deny" mode needs "Full": each host must pass the proxy.
 */
function basePolicy(egress: string): AzureEgressPolicy {
  return egress === "deny"
    ? { defaultAction: "Deny", trafficInspection: "Full" }
    : { defaultAction: "Allow", trafficInspection: "Partial" };
}

export function toAzureRule(rule: RequestRule, index: number): NonNullable<AzureEgressPolicy["rules"]>[number] {
  const headers: AzureHeaderOperation[] = Object.entries(rule.headers).map(([name, value]) => ({ operation: "Set", name, value }));
  // The Azure egress proxy cannot match a port. A rule for a different port must not apply to all ports.
  if (rule.port !== undefined && rule.port !== (rule.scheme === "http" ? 80 : 443)) {
    throw new SandError("unsupported", `azure: an egress rule cannot match the port ${rule.port}`);
  }
  const match = {
    host: rule.host,
    ...(rule.scheme && rule.scheme !== "https" ? { scheme: rule.scheme } : {}),
    ...(rule.path ? { path: rule.path } : {}),
    ...(rule.methods?.length ? { methods: [...rule.methods] } : {}),
  };
  const name = `sand-${index + 1}`;
  if (!rule.forward) return { name, match, action: { type: "Transform", headers } };
  const { host, path, scheme } = rule.forward;
  return { name, match, action: { type: "Rewrite", host, path, ...(scheme && scheme !== "https" ? { scheme } : {}), headers } };
}

/** Quote one word for a POSIX shell. */
function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function token(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

function toInfo(sandbox: AzureSandbox): PlacementInfo {
  const labels = sandbox.labels ?? {};
  return {
    placement: {
      backend: "azure",
      ref: sandbox.id,
      generation: Number(labels[LABEL_GENERATION] ?? 0),
    },
    sandboxId: labels[LABEL_SANDBOX] ?? "",
    name: labels[LABEL_NAME] ?? "",
    state: azureState(sandbox.state),
    detail: sandbox.state,
  };
}

/**
 * The state of an Azure sandbox for sand. The API showed only "Running", "Stopped" and "Failed" in tests (2026-12-03):
 * its stop and resume calls return when the change is complete. The other names are for a later API version. A name
 * that sand does not know is "unknown", never "stopped".
 */
export function azureState(state: string | undefined): PlacementState {
  switch ((state ?? "").toLowerCase()) {
    case "running":
      return "running";
    case "stopped":
    case "suspended":
      return "stopped";
    case "failed":
      return "failed";
    case "creating":
    case "provisioning":
    case "starting":
    case "resuming":
      return "starting";
    case "stopping":
    case "suspending":
    case "deleting":
      return "stopping";
    default:
      return "unknown";
  }
}

function scriptError(action: string, result: ShellResult): SandError {
  const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
  return new SandError("backend", `azure: ${action} failed: ${detail}`);
}

/** 409: the sandbox changed its state at the same time. The caller then waits for the state. */
function ignoreConflict(error: unknown): void {
  if (!(error instanceof AzureApiError && error.status === 409)) throw error;
}
