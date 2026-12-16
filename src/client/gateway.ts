import type { RequestRule } from "../contract/backend.ts";
import { DEFAULT_MAX_CONTEXT_WINDOW } from "../contract/models.ts";
import { VERSION } from "../version.ts";
import type { McpEntry } from "./mcp-servers.ts";
import { type ExecRequest, type ExecResult, SandError } from "../contract/types.ts";
import type { LoginStatus } from "./control.ts";
import type { SandboxFeeds } from "../contract/feeds.ts";
import { NPMRC_PATH, NUGET_CONFIG_PATH, npmrc, nugetConfig } from "./feed-settings.ts";
import { HANDOFF_PATH, handoffScript, HINT_PATHS, RETIRED_PATHS, skillFiles, withHint } from "./handoff.ts";

/**
 * The connection between one sandbox and the model gateway of the control
 * plane (see docs/control-plane.md).
 *
 * The sandbox gets a sandbox token and the settings for each harness. It
 * gets no provider login. All files are in the home folder of the sandbox,
 * thus a stop and a start keep them.
 */

const HOME = "/state/home";
/** Line 1: the address of the control plane. Line 2: the sandbox token, or OUTSIDE_TOKEN. */
export const TOKEN_PATH = `${HOME}/.sand/token`;
/** The provider settings of OMP. */
export const OMP_MODELS_PATH = `${HOME}/.omp/agent/models.yml`;
/** The Git settings that send the requests for a Git host to the Git proxy. */
export const GIT_CONFIG_PATH = `${HOME}/.sand/gitconfig`;
/** The Git settings of the user in the sandbox. `sand` adds only an "include" of its file. */
export const USER_GIT_CONFIG_PATH = `${HOME}/.gitconfig`;
/** A shell file with the variables for Claude Code. */
export const CLAUDE_ENV_PATH = `${HOME}/.sand/claude.env`;
/** The MCP settings of omp and of Claude Code. connectSandbox adds the relay server of the service to both. */
export const OMP_MCP_PATH = `${HOME}/.omp/agent/mcp.json`;
export const CLAUDE_JSON_PATH = `${HOME}/.claude.json`;
/** The reason why the Git identity of the sandbox is missing; empty when there is no problem. */
export const GIT_IDENTITY_WARNING_PATH = `${HOME}/.sand/git-identity-warning`;
/** A shell file with the variables for the Azure identity. The base image loads it (see /etc/sand-env). */
export const AZURE_ENV_PATH = `${HOME}/.sand/azure.env`;

/**
 * The text that a sandbox holds in place of the sandbox token when the credentials
 * stay outside the sandbox. The egress proxy of the cloud backend replaces it with
 * the real token (see docs/agent-identity.md). It is not a secret.
 */
export const OUTSIDE_TOKEN = "outside";

/** The part of the engine that this module uses. */
export interface SandboxFiles {
  putFile(name: string, path: string, data: Uint8Array, mode?: number): Promise<void>;
  getFile(name: string, path: string): Promise<Uint8Array>;
  /** Run a command in the sandbox. Not there: connectSandbox does not remove the files of older versions (RETIRED_PATHS). */
  exec?(name: string, request: ExecRequest): Promise<ExecResult>;
}

/** The part of the control plane client that this module uses. */
export interface ControlApi {
  readonly url: string;
  logins(): Promise<LoginStatus[]>;
  /**
   * A new sandbox token. For a sandbox with the credentials outside, the answer is OUTSIDE_TOKEN:
   * the control plane keeps the token in the rules, and makes a new one only if necessary or if `fresh` is true.
   */
  sandboxToken(sandboxId: string, options?: { fresh?: boolean }): Promise<string>;
  sandboxAccess(sandboxId: string): Promise<SandboxAccess>;
  revokeSandbox(sandboxId: string): Promise<number>;
  /** The token request for a sandbox whose proxy is on this computer (see ControlClient.sandboxRules). */
  sandboxRules?(sandboxId: string, options: { fresh?: boolean; held: string | null }): Promise<LocalRulesAnswer>;
  /** The effective package feeds of the sandbox (docs/package-feeds.md). Not there: no feed settings. */
  sandboxFeeds?(sandboxId: string): Promise<SandboxFeeds>;
}

export interface SandboxAccess {
  /** The name of the agent identity of the sandbox, or null. */
  identity: string | null;
  /** True: the sandbox holds no token. The egress proxy adds the token to its requests. */
  credentialsOutside: boolean;
  /** Where the egress proxy is. Not there: "cloud" if the credentials are outside (a control plane of version 0.4). */
  proxy?: "cloud" | "local" | null;
  /**
   * The name of the service whose MCP endpoint the sandbox reaches through the relay (`/relay/<name>/mcp`), or null.
   * Only a sandbox that the service made, when the service has `relay.mcp` (docs/service-callers.md, "Relay").
   */
  mcpRelay?: string | null;
  /**
   * Every relay MCP server of the sandbox: `mcpRelay` and each platform relay with `relay.mcp`. Not there: only
   * `mcpRelay` (a control plane before platform relays).
   */
  mcpRelays?: string[];
  /** The MCP gateways (SAND_GATEWAYS) that the sandbox can reach. They go into the settings only when an entry names them. */
  mcpGateways?: string[];
  /** The admin catalog of MCP servers (SAND_MCP_SERVERS). */
  mcpCatalog?: Record<string, McpEntry>;
  /**
   * The largest context window of a model in the sandbox (SAND_MAX_CONTEXT_WINDOW). Null: no limit. Not there:
   * DEFAULT_MAX_CONTEXT_WINDOW (a control plane before 0.19.3).
   */
  maxContextWindow?: number | null;
}

/** The answer of the control plane for a sandbox whose proxy is on this computer. */
export interface LocalRulesAnswer {
  /** The real token if `rules` is "local". Else OUTSIDE_TOKEN. */
  token: string;
  rules: "local" | "kept";
  requestRules?: RequestRule[];
  /** The hosts that the proxy lets out in the modes "deny" and "allow-list" (the feeds of the sandbox). Since 0.24.0. */
  allowHosts?: string[];
}

/** The egress proxy of one sandbox on this computer (see DockerBackend). */
export interface LocalProxy {
  /**
   * The address of the proxy in the sandbox, by its network name (for example "http://sand-proxy:3128").
   * The files in the sandbox use it in place of the address of the control plane: the proxy sends
   * these requests to the control plane with the token.
   */
  readonly url: string;
  /** The token in the rules of the proxy now, or null. */
  held(): Promise<string | null>;
  /** Write the rules, and the address of the control plane for the requests to the proxy itself. */
  setRules(rules: RequestRule[], control: string, allowHosts?: readonly string[]): Promise<void>;
}

/** The MCP part of a sandbox: what `syncMcp` needs (docs/mcp.md). */
export interface McpLink {
  /** The address of the control plane in the files of the sandbox. Null: no gateway can be written. */
  base: string | null;
  /** The relays and gateways that the sandbox can reach. */
  relays: string[];
  /** The relays whose MCP server every such sandbox gets (the platform layer). */
  platform: string[];
  /** The admin catalog. */
  catalog: Record<string, McpEntry>;
}

export interface GatewayLink {
  /** The providers that have a good login in the control plane. */
  providers: string[];
  /** The Git hosts that have a good login in the control plane. */
  gitHosts: string[];
  /** The name of the agent identity of the sandbox, or null. */
  identity: string | null;
  /** True: the sandbox holds no token (see SandboxAccess). */
  credentialsOutside: boolean;
  /** True if this call asked the control plane for a sandbox token. */
  newToken: boolean;
  /** The MCP part of the sandbox (docs/mcp.md). */
  mcp?: McpLink;
  /** Why the Git identity (name and e-mail for commits) is missing although there is a GitHub login; null or not there if none. */
  gitUserError?: string | null;
  /**
   * For each provider with no context window overrides because the model catalog did not load: why (see
   * catalogOverrides). A provider that the catalog does not know gets the reason only in models.yml.
   */
  contextProblems?: Record<string, string>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Buffer.from(digest).toString("hex");
}

/**
 * Refuse the credentials outside the sandbox with a control plane address that is not "https:".
 * The proxy sends the sandbox token to this address: it must not cross the network in clear text.
 */
export function needHttpsControl(controlUrl: string): void {
  let protocol = "";
  try {
    protocol = new URL(controlUrl).protocol;
  } catch {
    protocol = "";
  }
  if (protocol !== "https:") {
    throw new SandError(
      "invalid",
      `the credentials outside the sandbox need an https address of the control plane, not "${controlUrl}". Run: sand config control https://<address>`,
    );
  }
}

/** The address that a harness in the sandbox uses for model requests. */
export function gatewayUrl(controlUrl: string): string {
  return `${controlUrl.replace(/\/+$/, "")}/gateway`;
}

/**
 * Each catalog model of a provider, with a context window of `max` or less. omp uses a `modelOverrides` entry (key:
 * the model id without the provider) in place of its own catalog value. Then its compaction and the context usage that
 * it reports (the meter of the web app) use the smaller window.
 *
 * Each model gets an entry, also when the catalog of Sand gives a window below `max`: the OMP of the sandbox has its
 * own catalog, of another version, and it can give a larger window for the same model (github-copilot/gpt-6-luna:
 * 272,000 here, 1,050,000 in OMP 18.22.2). The entry makes the window of the sandbox the smaller of the two values.
 */
export interface ContextOverride {
  id: string;
  contextWindow: number;
  maxContextWindow: number;
}

/** The catalog loads only here (a dynamic import): it adds about 200 ms to the start of each CLI command. */
export async function contextOverrides(provider: string, max: number | null): Promise<ContextOverride[]> {
  return (await catalogOverrides(provider, max)).models;
}

/**
 * The overrides of a provider, and why there are none when a limit applies (`problem`, else null). With no entry,
 * OMP uses the window of its own catalog (1,050,000 for github-copilot/gpt-6-luna in OMP 18.22.2), so the caller
 * must tell it: models.yml gets the reason, and the person or the activity log gets a warning.
 */
export async function catalogOverrides(
  provider: string,
  max: number | null,
): Promise<{ models: ContextOverride[]; problem: string | null; loadFailed?: true }> {
  if (max === null) return { models: [], problem: null };
  let models: unknown;
  try {
    const { getBundledModels } = await import("@oh-my-pi/pi-catalog");
    models = getBundledModels(provider as never);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { models: [], problem: `the model catalog did not load (${reason.split("\n")[0]!.slice(0, 200)})`, loadFailed: true };
  }
  const list = Array.isArray(models)
    ? models.filter((model): model is { id: string; contextWindow?: number | null } => typeof model?.id === "string")
    : [];
  if (list.length === 0) return { models: [], problem: `the model catalog of sand ${VERSION} has no models for ${provider}` };
  return {
    models: list
      .map((model) => ({ id: model.id, contextWindow: Math.min(model.contextWindow ?? max, max), maxContextWindow: max }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    problem: null,
  };
}

/**
 * OMP sends the requests for these providers to the gateway ("pi-native"
 * transport: `POST <baseUrl>/v1/pi/stream`). The key is the sandbox token.
 * `overrides`: for each provider, the models with a smaller context window (see contextOverrides).
 */
export function ompModels(
  controlUrl: string,
  token: string,
  providers: string[],
  overrides: Record<string, ContextOverride[]> = {},
  writer?: { by: string; problems?: Record<string, string> },
): string {
  // The writer and its version: the CLI and the control plane both write this file, and an old CLI writes old rules.
  const header = writer
    ? `# Written by sand ${VERSION} (${writer.by}). Do not edit: sand writes this file again.`
    : "# Written by sand. Do not edit: sand writes this file again.";
  const lines = [header, "providers:"];
  const fixed = lines.length;
  for (const provider of [...providers].sort()) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(provider)) continue;
    lines.push(
      `  ${provider}:`,
      `    baseUrl: ${JSON.stringify(gatewayUrl(controlUrl))}`,
      `    apiKey: ${JSON.stringify(token)}`,
      "    transport: pi-native",
    );
    const models = overrides[provider] ?? [];
    const problem = writer?.problems?.[provider];
    if (problem) lines.push(`    # No modelOverrides: ${problem.replace(/[\r\n]+/g, " ")}. OMP uses the context windows of its own catalog.`);
    if (models.length > 0) {
      lines.push(`    # The context window of these models is ${models[0]!.maxContextWindow} tokens or less (SAND_MAX_CONTEXT_WINDOW).`, "    modelOverrides:");
      for (const model of models) {
        lines.push(
          `      ${JSON.stringify(model.id)}:`,
          `        contextWindow: ${model.contextWindow}`,
          `        maxContextWindow: ${model.maxContextWindow}`,
        );
      }
    }
  }
  if (lines.length === fixed) lines[1] = "providers: {}";
  return `${lines.join("\n")}\n`;
}

/** Claude Code sends its requests to `<base address>/v1/messages` with the token as the bearer. */
export function claudeEnv(controlUrl: string, token: string): string {
  return [
    "# Written by sand. Do not edit: sand writes this file again.",
    `export ANTHROPIC_BASE_URL='${gatewayUrl(controlUrl)}'`,
    `export ANTHROPIC_AUTH_TOKEN='${token}'`,
    "export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
    "",
  ].join("\n");
}

/**
 * The address that a program in the sandbox uses for a token of the agent
 * identity. It has the format of a managed identity endpoint, thus the Azure
 * CLI and the Azure SDKs use it with no change (see docs/agent-identity.md).
 */
export function identityUrl(controlUrl: string): string {
  return `${controlUrl.replace(/\/+$/, "")}/identity/token`;
}

/** The variables for the Azure identity. With no identity, the file removes them. */
export function azureEnv(controlUrl: string, token: string, identity: string | null): string {
  const lines = ["# Written by sand. Do not edit: sand writes this file again."];
  if (identity !== null && /^[a-z][a-z0-9-]*$/.test(identity)) {
    lines.push(
      `export SAND_IDENTITY='${identity}'`,
      `export IDENTITY_ENDPOINT='${identityUrl(controlUrl)}'`,
      `export IDENTITY_HEADER='${token}'`,
    );
  } else {
    lines.push("unset SAND_IDENTITY IDENTITY_ENDPOINT IDENTITY_HEADER");
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Sign the Azure CLI in to the agent identity, one time for each identity.
 * No identity, or no Azure CLI in the image: do nothing.
 */
export const AZURE_LOGIN =
  `. ${AZURE_ENV_PATH} 2>/dev/null; [ -n "\${SAND_IDENTITY:-}" ] || exit 0; ` +
  "command -v az >/dev/null 2>&1 || exit 0; " +
  'mark="$HOME/.azure/sand-identity"; [ "$(cat "$mark" 2>/dev/null)" = "$SAND_IDENTITY" ] && exit 0; ' +
  'az login --identity --allow-no-subscriptions --output none && printf "%s" "$SAND_IDENTITY" >"$mark"';

/** The address that Git in the sandbox uses for a Git host. */
export function gitProxyUrl(controlUrl: string): string {
  return `${controlUrl.replace(/\/+$/, "")}/git`;
}

/**
 * Git settings: an address of a Git host goes to the Git proxy, and the
 * password for the proxy is the sandbox token from the token file. Thus the
 * sandbox holds no Git token, and a normal `git clone https://<host>/...` works.
 */
/** A Git host of the gitconfig: its name, and the rewrites that the control plane gives for it (Azure DevOps). */
export interface GitHostConfig {
  host: string;
  /** Not there: `<host>/` for `https://<host>/`, `git@<host>:` and `ssh://git@<host>/`. */
  rewrites?: { path: string; insteadOf: string[] }[];
}

const REWRITE_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/$/;
/** A URL prefix of `insteadOf`: no space, no quote, no backslash, no control character. */
const REWRITE_PREFIX = /^[^\s"\\\x00-\x1f\x7f]{1,300}$/;

export function gitConfig(controlUrl: string, hosts: (string | GitHostConfig)[], user?: { name: string; email: string } | null): string {
  const proxy = gitProxyUrl(controlUrl);
  const helper = `!f() { test "$1" = get && echo username=sand && echo "password=$(sed -n 2p ${TOKEN_PATH})"; }; f`;
  const lines = [
    "# Written by sand. Do not edit: sand writes this file again.",
    `[credential "${proxy}"]`,
    `\thelper = "${helper.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
  ];
  const items = hosts.map((item) => (typeof item === "string" ? { host: item } : item)).sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  for (const { host, rewrites } of items) {
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(host)) continue;
    if (!rewrites) {
      lines.push(
        `[url "${proxy}/${host}/"]`,
        `\tinsteadOf = https://${host}/`,
        `\tinsteadOf = git@${host}:`,
        `\tinsteadOf = ssh://git@${host}/`,
      );
      continue;
    }
    // The rewrites of the control plane. Each path stays under the host, and a value that a gitconfig cannot hold is left out.
    for (const rewrite of rewrites) {
      if (!REWRITE_PATH.test(rewrite.path) || !rewrite.path.startsWith(`${host}/`)) continue;
      const prefixes = rewrite.insteadOf.filter((prefix) => REWRITE_PREFIX.test(prefix));
      if (prefixes.length === 0) continue;
      lines.push(`[url "${proxy}/${rewrite.path}"]`, ...prefixes.map((prefix) => `\tinsteadOf = ${prefix}`));
    }
  }
  // The person of the Git login is the author. A setting of the repository (.git/config) has priority.
  if (user && /^[^\s<>@]+@[^\s<>@]+$/.test(user.email)) {
    const value = (text: string) => `"${text.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    lines.push("[user]", `\tname = ${value(user.name.slice(0, 200))}`, `\temail = ${value(user.email)}`);
  }
  return `${lines.join("\n")}\n`;
}

const GIT_INCLUDE = `[include]\n\tpath = ${GIT_CONFIG_PATH}\n`;

/** The shell prefix that loads the variables for Claude Code, then runs the command. */
export const CLAUDE_ENV_PREFIX = ["sh", "-c", `. ${CLAUDE_ENV_PATH}; exec "$@"`, "sh"];

/** Remove RETIRED_PATHS in the sandbox. A failure is not fatal: the files only hold old instructions and no secret. */
async function removeRetired(files: SandboxFiles, name: string): Promise<void> {
  if (!files.exec) return;
  try {
    await files.exec(name, { argv: ["rm", "-rf", "--", ...RETIRED_PATHS], cwd: "/", timeoutMs: 30_000 });
  } catch {
    // The next connect tries again.
  }
}

async function readToken(files: SandboxFiles, name: string, controlUrl: string): Promise<string | null> {
  let text: string;
  try {
    text = decoder.decode(await files.getFile(name, TOKEN_PATH));
  } catch (error) {
    if (error instanceof SandError && error.code === "not_found") return null;
    throw error;
  }
  const [url, token] = text.split("\n").map((line) => line.trim());
  // A token of a different control plane has no value here.
  if (url !== controlUrl || !token) return null;
  if (token !== OUTSIDE_TOKEN && !/^sbt_[A-Za-z0-9_-]+$/.test(token)) return null;
  return token;
}

/**
 * Whether `sand new` gives the sandbox its token and the gateway settings (connectSandbox). A harness and the
 * credentials outside need them. A cloud sandbox of a control plane needs them with no harness too: the Docker
 * tunnel (`sand-docker-tunnel`) reads the token file at each connection, and without it `docker` gets a 502.
 */
export function connectsAtCreate(input: { harness?: string; credentials?: string; backend: string; control: boolean }): boolean {
  return Boolean(input.harness) || input.credentials === "outside" || (input.backend === "azure" && input.control);
}

/**
 * Make sure that the sandbox has a sandbox token and the gateway settings.
 * It is safe to call this again: the token stays, and the settings follow
 * the logins that the engineer has at that time.
 *
 * For a sandbox with the credentials outside, each call asks the control plane.
 * The control plane keeps the token in the rules of the egress proxy, and the files
 * get only OUTSIDE_TOKEN. The control plane sets new rules only for a new placement
 * (after a move), for changed rules, or with `fresh` (see docs/agent-identity.md).
 * `fresh` has no effect on a sandbox that holds its token.
 *
 * For a sandbox whose proxy is on this computer (a Docker sandbox with the credentials outside),
 * `proxy` gives the proxy: the token goes into its rules, never into the sandbox. The files in the
 * sandbox then point at the proxy by its network name, not at the control plane. With `outside`,
 * the call fails if the control plane does not keep the credentials outside (for example an old
 * control plane): then no token goes into the sandbox.
 */
export async function connectSandbox(
  files: SandboxFiles,
  control: ControlApi,
  sandbox: { id: string; name: string },
  options: { fresh?: boolean; proxy?: LocalProxy; outside?: boolean; writer?: string } = {},
): Promise<GatewayLink> {
  const logins = (await control.logins()).filter((login) => login.status === "ok");
  const providers = logins.filter((login) => login.kind !== "git").map((login) => login.provider);
  const gitHosts = logins.flatMap((login) => (login.kind === "git" && login.host ? [login.host] : []));
  const gitHostConfigs = logins.flatMap((login): GitHostConfig[] =>
    login.kind === "git" && login.host ? [{ host: login.host, ...(Array.isArray(login.gitRewrites) ? { rewrites: login.gitRewrites } : {}) }] : [],
  );
  const gitUser = logins.find((login) => login.kind === "git" && login.gitUser)?.gitUser ?? null;
  // Not silent: the sandbox gets the reason in a file, and the caller gets it in the link. No fallback identity is written.
  const gitUserError = logins.find((login) => login.kind === "git" && login.gitUserError)?.gitUserError ?? null;
  const access = await control.sandboxAccess(sandbox.id);
  const local = access.credentialsOutside && access.proxy === "local";
  if (options.outside && !local) {
    throw new SandError(
      "backend",
      "the sandbox must not hold its token, but the control plane does not keep it outside; " +
        "the control plane must have version 0.5.0 or later. No token went into the sandbox",
    );
  }
  let token = await readToken(files, sandbox.name, control.url);
  // After a move, the file can have a token of the wrong kind. A real token must leave the sandbox.
  if (access.credentialsOutside || token === OUTSIDE_TOKEN) token = null;
  let newToken = token === null;
  /** The address of the control plane in the files of the sandbox. */
  let base = control.url;
  if (local) {
    if (!options.proxy || !control.sandboxRules) {
      throw new SandError("unsupported", `the credentials of "${sandbox.name}" stay in a proxy on a computer, and this backend has no such proxy`);
    }
    const held = await options.proxy.held();
    const answer = await control.sandboxRules(sandbox.id, { fresh: options.fresh, held: held ? await sha256(held) : null });
    if (answer.rules === "local") {
      if (!answer.requestRules || !/^sbt_[A-Za-z0-9_-]+$/.test(answer.token)) {
        throw new SandError("backend", "the control plane gave no valid rules for the proxy");
      }
      const allowHosts = Array.isArray(answer.allowHosts) ? answer.allowHosts.filter((host) => typeof host === "string" && /^(\*\.)?[a-z0-9.-]+$/.test(host)) : [];
      await options.proxy.setRules(answer.requestRules, control.url, allowHosts);
    } else if (answer.rules !== "kept") {
      throw new SandError("backend", "the control plane gave an unknown answer for the proxy");
    }
    newToken = answer.rules === "local";
    token = OUTSIDE_TOKEN;
    // The sandbox reaches the control plane only through the proxy, by its network name.
    base = options.proxy.url;
    await files.putFile(sandbox.name, TOKEN_PATH, encoder.encode(`${base}\n${token}\n`), 0o600);
  } else if (token === null) {
    token = await control.sandboxToken(sandbox.id, access.credentialsOutside && options.fresh ? { fresh: true } : undefined);
    if (access.credentialsOutside && token !== OUTSIDE_TOKEN) {
      throw new SandError("backend", "the control plane gave a sandbox token for a sandbox with the credentials outside");
    }
    if (!access.credentialsOutside && token === OUTSIDE_TOKEN) {
      throw new SandError("backend", "the control plane gave no sandbox token; run the command again");
    }
    await files.putFile(sandbox.name, TOKEN_PATH, encoder.encode(`${control.url}\n${token}\n`), 0o600);
  }
  const maxContextWindow = access.maxContextWindow === undefined ? DEFAULT_MAX_CONTEXT_WINDOW : access.maxContextWindow;
  const overrides: Record<string, ContextOverride[]> = {};
  const problems: Record<string, string> = {};
  const contextProblems: Record<string, string> = {};
  for (const provider of providers) {
    const found = await catalogOverrides(provider, maxContextWindow);
    overrides[provider] = found.models;
    if (found.problem) problems[provider] = found.problem;
    if (found.problem && found.loadFailed) contextProblems[provider] = found.problem;
  }
  const writer = { by: options.writer ?? "cli", problems };
  await files.putFile(sandbox.name, OMP_MODELS_PATH, encoder.encode(ompModels(base, token, providers, overrides, writer)), 0o600);
  await files.putFile(sandbox.name, CLAUDE_ENV_PATH, encoder.encode(claudeEnv(base, token)), 0o600);
  const { identity, credentialsOutside } = access;
  await files.putFile(sandbox.name, AZURE_ENV_PATH, encoder.encode(azureEnv(base, token, identity)), 0o600);
  await files.putFile(sandbox.name, GIT_CONFIG_PATH, encoder.encode(gitConfig(base, gitHostConfigs, gitUser)), 0o600);
  // Empty when the identity is fine: SandboxFiles has no delete, so an old warning is cleared this way.
  await files.putFile(sandbox.name, GIT_IDENTITY_WARNING_PATH, encoder.encode(gitUserError ? `${gitUserError}\n` : ""), 0o644);
  let userConfig = "";
  try {
    userConfig = decoder.decode(await files.getFile(sandbox.name, USER_GIT_CONFIG_PATH));
  } catch (error) {
    if (!(error instanceof SandError && error.code === "not_found")) throw error;
  }
  if (!userConfig.includes(GIT_CONFIG_PATH)) {
    const text = userConfig && !userConfig.endsWith("\n") ? `${userConfig}\n` : userConfig;
    await files.putFile(sandbox.name, USER_GIT_CONFIG_PATH, encoder.encode(text + GIT_INCLUDE), 0o644);
  }
  // The hand-off to an engineer when a push fails (docs/git.md, "When a push fails").
  await files.putFile(sandbox.name, HANDOFF_PATH, encoder.encode(handoffScript(sandbox.name)), 0o755);
  // The files of older versions: the command sand-github and its skill. GitHub work goes through the MCP gateway now (docs/git.md).
  await removeRetired(files, sandbox.name);
  for (const skill of skillFiles()) await files.putFile(sandbox.name, skill.path, encoder.encode(skill.text), 0o644);
  for (const path of HINT_PATHS) {
    let current = "";
    try {
      current = decoder.decode(await files.getFile(sandbox.name, path));
    } catch (error) {
      if (!(error instanceof SandError && error.code === "not_found")) throw error;
    }
    const next = withHint(current);
    if (next !== current) await files.putFile(sandbox.name, path, encoder.encode(next), 0o644);
  }
  await writeFeedSettings(files, control, sandbox);
  const relays = access.mcpRelays ?? (access.mcpRelay ? [access.mcpRelay] : []);
  // The MCP gateways of the sandbox: only with the credentials outside (the egress proxy adds the token on /relay/*).
  const outside = access.credentialsOutside;
  const mcp: McpLink = {
    base: outside ? base : null,
    relays: outside ? [...relays, ...(access.mcpGateways ?? []).filter((name) => !relays.includes(name))] : [],
    platform: outside ? relays : [],
    catalog: access.mcpCatalog ?? {},
  };
  if (relays.length > 0) {
    for (const path of [OMP_MCP_PATH, CLAUDE_JSON_PATH]) {
      let current = "";
      try {
        current = decoder.decode(await files.getFile(sandbox.name, path));
      } catch (error) {
        if (!(error instanceof SandError && error.code === "not_found")) throw error;
      }
      let next: string | null = current;
      for (const name of relays) {
        // A URL only: the egress proxy adds the sandbox token on /relay/*, and Sand adds the service credential.
        const url = `${base.replace(/\/+$/, "")}/relay/${encodeURIComponent(name)}/mcp`;
        next = next === null ? null : withMcpServer(next, name, url);
      }
      if (next !== null && next !== current) await files.putFile(sandbox.name, path, encoder.encode(next), 0o600);
    }
  }
  return {
    providers, gitHosts, identity, credentialsOutside, newToken, mcp,
    ...(gitUserError ? { gitUserError } : {}),
    ...(Object.keys(contextProblems).length > 0 ? { contextProblems } : {}),
  };
}

/**
 * The client settings of the package feeds (docs/package-feeds.md, section 4.4): the real URLs, no credential. A
 * control plane with no feeds, or an older one, gives no feeds; then a block of Sand from before is removed.
 */
async function writeFeedSettings(files: SandboxFiles, control: ControlApi, sandbox: { id: string; name: string }): Promise<void> {
  if (!control.sandboxFeeds) return;
  let feeds: SandboxFeeds["feeds"];
  try {
    feeds = (await control.sandboxFeeds(sandbox.id)).feeds;
  } catch (error) {
    // A control plane before the package feeds has no such route: no settings, and no stop of the connect.
    if (error instanceof SandError && error.code === "not_found") return;
    throw error;
  }
  for (const [path, write] of [[NUGET_CONFIG_PATH, nugetConfig], [NPMRC_PATH, npmrc]] as const) {
    let current = "";
    try {
      current = decoder.decode(await files.getFile(sandbox.name, path));
    } catch (error) {
      if (!(error instanceof SandError && error.code === "not_found")) throw error;
    }
    const next = write(current, feeds);
    if (next !== null) await files.putFile(sandbox.name, path, encoder.encode(next), 0o644);
  }
}

/**
 * The text of an MCP settings file with the HTTP server `name` at `url` in `mcpServers`. The other content stays.
 * Null when the file is not a JSON object: Sand does not overwrite a file that it cannot read.
 */
export function withMcpServer(text: string, name: string, url: string): string | null {
  let root: unknown = {};
  if (text.trim() !== "") {
    try {
      root = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  const object = root as Record<string, unknown>;
  const servers = object.mcpServers;
  if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) return null;
  const current = (servers ?? {}) as Record<string, unknown>;
  const entry = current[name] as { type?: unknown; url?: unknown } | undefined;
  // The same address with a query (`?load=` of the tool patterns, written by syncMcp) is the same server.
  const same = typeof entry?.url === "string" && (entry.url === url || entry.url.startsWith(`${url}?`));
  if (entry && entry.type === "http" && same && Object.keys(entry).length === 2) return text;
  object.mcpServers = { ...current, [name]: { type: "http", url } };
  return `${JSON.stringify(object, null, 2)}\n`;
}

export { OMP_SETUP_DONE } from "../harness/omp-setup.ts";
