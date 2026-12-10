import { accessToken } from "../client/entra.ts";
import { SandError } from "../contract/types.ts";

/**
 * The REST API of Azure Container Apps Sandboxes (a preview API).
 *
 * `sand` calls the API directly, thus it does not need the `aca` program.
 * All knowledge of the addresses and the message formats is in this file.
 */

const API_VERSION = "2026-02-01-preview";
/** The audience of the Entra token for the API. */
/** The audience of the Entra token. */
export const AZURE_RESOURCE = "https://management.azuredevcompute.io";
/** An automatic job gives the token for the API in this variable. */
const TOKEN_VARIABLE = "SAND_AZURE_TOKEN";

export interface AzureSettings {
  subscription: string;
  resourceGroup: string;
  /** Name of the sandbox group (Microsoft.App/sandboxGroups). */
  group: string;
  region: string;
}

export interface AzureSandbox {
  id: string;
  state: string;
  labels?: Record<string, string>;
  ports?: { port: number; url?: string }[];
}

export interface AzureDisk {
  id: string;
  name?: string;
  status?: { state?: string; createdAt?: string };
}

/** A header operation of an egress rule. */
export interface AzureHeaderOperation {
  operation: "Set" | "Insert" | "Remove";
  name: string;
  value?: string;
}

/**
 * The egress policy of a sandbox. The first rule that matches applies.
 * "Partial" inspection reads only the hosts of Transform, Deny and Rewrite rules, and it refuses Allow rules.
 * "Full" inspection reads all hosts.
 */
export interface AzureEgressPolicy {
  defaultAction: "Allow" | "Deny";
  trafficInspection: "None" | "Partial" | "Full";
  rules?: {
    name: string;
    match: { host: string; scheme?: string; path?: string; methods?: string[] };
    action:
      | { type: "Allow" | "Deny" }
      | { type: "Transform"; headers: AzureHeaderOperation[] }
      | { type: "Rewrite"; host: string; path?: string; scheme?: string; headers?: AzureHeaderOperation[] };
  }[];
}

export interface ShellResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface CallOptions {
  query?: Record<string, string>;
  json?: unknown;
  body?: Uint8Array;
  timeoutMs?: number;
}

/** An answer of the API that is not a success. */
export class AzureApiError extends SandError {
  constructor(
    readonly status: number,
    action: string,
    detail: string,
  ) {
    super("backend", `azure: ${action} failed (${status}): ${detail}`);
  }
}

export class AzureApi {
  constructor(
    private readonly settings: () => AzureSettings,
    /** Only for tests: the address of a local copy of the API. */
    private readonly endpoint = process.env.SAND_AZURE_ENDPOINT,
    /** Gives the token for the API. Default: the sign-in of the engineer. */
    private readonly tokenSource?: (fresh: boolean) => Promise<string>,
  ) {}

  /** The address of the sandbox group, with the protocol that the caller gives. */
  private base(protocol: "https" | "wss"): string {
    const { subscription, resourceGroup, group, region } = this.settings();
    const origin = this.endpoint ?? `https://management.${region}.azuredevcompute.io`;
    return (
      origin.replace(/\/+$/, "").replace(/^http/, protocol === "wss" ? "ws" : "http") +
      `/subscriptions/${subscription}/resourceGroups/${resourceGroup}/sandboxGroups/${group}`
    );
  }

  private url(protocol: "https" | "wss", path: string, query: Record<string, string> = {}): string {
    const parameters = new URLSearchParams({ "api-version": API_VERSION, ...query });
    return `${this.base(protocol)}${path}?${parameters}`;
  }

  private token(fresh = false): Promise<string> {
    if (this.tokenSource) return this.tokenSource(fresh);
    return accessToken({ resource: AZURE_RESOURCE, variable: TOKEN_VARIABLE }, fresh);
  }

  /** Send one request. Null: the API has no such object (404). */
  private async call(action: string, method: string, path: string, options: CallOptions = {}): Promise<Response | null> {
    const url = this.url("https", path, options.query);
    const send = async (fresh: boolean) => {
      const headers: Record<string, string> = { authorization: `Bearer ${await this.token(fresh)}` };
      if (options.json !== undefined) headers["content-type"] = "application/json";
      if (options.body !== undefined) headers["content-type"] = "application/octet-stream";
      try {
        return await fetch(url, {
          method,
          headers,
          body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
          signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined,
        });
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") {
          throw new SandError("backend", `azure: ${action} did not complete in ${options.timeoutMs} ms`);
        }
        throw new SandError("backend", `azure: ${action} failed: cannot connect to the sandbox API`, { cause: error });
      }
    };

    let response = await send(false);
    // The token in memory can be too old. Get a new token one time.
    if (response.status === 401) response = await send(true);
    // 429 and 503: the API is busy. These answers are safe to send again.
    for (const wait of [500, 2000, 5000]) {
      if (response.status !== 429 && response.status !== 503) break;
      await Bun.sleep(wait);
      response = await send(false);
    }
    if (response.status === 404) return null;
    if (!response.ok) throw new AzureApiError(response.status, action, await problem(response));
    return response;
  }

  private async must(action: string, method: string, path: string, options: CallOptions = {}): Promise<Response> {
    const response = await this.call(action, method, path, options);
    if (!response) throw new AzureApiError(404, action, "not found");
    return response;
  }

  async list(): Promise<AzureSandbox[]> {
    return (await (await this.must("the list of sandboxes", "GET", "/sandboxes")).json()) as AzureSandbox[];
  }

  async get(id: string): Promise<AzureSandbox | null> {
    const response = await this.call("the read of a sandbox", "GET", `/sandboxes/${id}`);
    return response ? ((await response.json()) as AzureSandbox) : null;
  }

  async create(manifest: object): Promise<AzureSandbox> {
    const response = await this.must("the creation of a sandbox", "PUT", "/sandboxes", { json: manifest });
    return (await response.json()) as AzureSandbox;
  }

  /** False: the sandbox did not exist. */
  async remove(id: string): Promise<boolean> {
    return (await this.call("the removal of a sandbox", "DELETE", `/sandboxes/${id}`)) !== null;
  }

  async stop(id: string): Promise<void> {
    await this.must("the stop of a sandbox", "POST", `/sandboxes/${id}/stop`);
  }

  async resume(id: string): Promise<void> {
    await this.must("the start of a sandbox", "POST", `/sandboxes/${id}/resume`);
  }

  /** Run a shell command. The API gives the output as text. */
  async shell(id: string, command: string, timeoutMs?: number): Promise<ShellResult> {
    const response = await this.must("a command", "POST", `/sandboxes/${id}/executeShellCommand`, {
      json: { command },
      timeoutMs,
    });
    return (await response.json()) as ShellResult;
  }

  /** Write a file as root. False: the API refused the write (for example, no such folder). */
  async writeFile(id: string, path: string, data: Uint8Array): Promise<boolean> {
    try {
      await this.must("the write of a file", "PUT", `/sandboxes/${id}/files`, {
        query: { path, createDirs: "false" },
        body: data,
      });
      return true;
    } catch (error) {
      if (error instanceof AzureApiError && error.status < 500) return false;
      throw error;
    }
  }

  /** Null: no such file. */
  async readFile(id: string, path: string): Promise<Uint8Array | null> {
    let response: Response | null;
    try {
      response = await this.call("the read of a file", "GET", `/sandboxes/${id}/files`, { query: { path } });
    } catch (error) {
      if (error instanceof AzureApiError && error.status === 400) return null;
      throw error;
    }
    return response ? new Uint8Array(await response.arrayBuffer()) : null;
  }

  /**
   * Replace the egress policy of a sandbox. A proxy outside the sandbox applies it.
   * The policy can hold secrets: the caller must not write it to a log.
   */
  async setEgress(id: string, policy: AzureEgressPolicy): Promise<void> {
    await this.must("the change of the egress policy", "POST", `/sandboxes/${id}/egresspolicy`, { json: policy });
  }

  async disks(): Promise<AzureDisk[]> {
    return (await (await this.must("the list of disk images", "GET", "/diskimages")).json()) as AzureDisk[];
  }

  /** The address and the token for the terminal WebSocket of a sandbox. */
  async terminal(id: string): Promise<{ url: string; token: string }> {
    return { url: this.url("wss", `/sandboxes/${id}/exec/stream`), token: await this.token() };
  }
}

/** The API gives errors as "problem" documents with a title and a detail. */
async function problem(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const value = JSON.parse(text) as { title?: string; detail?: string; code?: string; error?: { code?: string; message?: string } };
    // The code (for example SandboxNotRunning) too: callers act on it (src/control/relay-grants.ts, notRunning).
    const code = value.error?.code ?? value.code;
    const parts = [value.title, code && !(value.title ?? "").includes(code) ? code : undefined, value.detail ?? value.error?.message].filter(Boolean);
    if (parts.length > 0) return parts.join(": ");
  } catch {
    // Not JSON. Use the text.
  }
  return text.trim().slice(0, 300) || response.statusText || "no detail";
}
