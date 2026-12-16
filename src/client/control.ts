import type { CatalogFeedView, SandboxFeeds } from "../contract/feeds.ts";
import type { GatewayInfo } from "../contract/gateway.ts";
import { CLIENT_HEADER, SERVICE_HEADER, VERSION, compareVersions, sameRelease } from "../version.ts";
import { type ExecRequest, type ExecResult, SandError } from "../contract/types.ts";
import type { ReleaseManifest, ReleaseTarget } from "../contract/release.ts";
import type { GitAccessRequestView, GitFailureView, GitGrantView, RepositoryCheck } from "../contract/repo-spec.ts";
import type { ApprovalMode, Item, Prompt, QuestionsInput, Session } from "../contract/session.ts";
import { accessToken, jwtExpiry } from "./entra.ts";
import { HttpApi } from "@sand/client-core/http.ts";
import type { LocalRulesAnswer, SandboxAccess } from "./gateway.ts";

/**
 * The client of the control plane service (see docs/control-plane.md).
 *
 * The Entra token comes from the variable SAND_CONTROL_TOKEN or from the
 * Azure CLI (see entra.ts). `sand` stores no token of its own.
 */

export interface ControlSettings {
  /** The address of the service. */
  url: string;
  /** The application (client) ID of the API app registration. */
  clientId: string;
  tenantId?: string;
  /** The API's delegated scope name. Default: sand.use. */
  scope?: string;
}

export function entraToken(settings: ControlSettings, fresh = false): Promise<string> {
  return accessToken({
    resource: `api://${settings.clientId}`,
    scope: `api://${settings.clientId}/${settings.scope ?? "sand.use"}`,
    tenantId: settings.tenantId,
    variable: "SAND_CONTROL_TOKEN",
  }, fresh);
}

/** A token is renewed this long before its "exp" claim. */
const RENEW_MARGIN_MS = 2 * 60_000;
/** The life of a token with no "exp" claim (not a JWT). */
const UNKNOWN_LIFE_MS = 30 * 60_000;

/**
 * The token source of a long-lived session API client (for example "sand wait" for hours). It holds one token
 * until shortly before its "exp" claim, then gets a new one. After a 401 answer, the next request gets a new
 * token with `fresh` (not a cached one), thus a caller can try the request again once.
 */
export function renewingToken(get: (fresh: boolean) => Promise<string>, now: () => number = Date.now): { token: () => Promise<string>; onUnauthorized: () => void } {
  let held: { value: string; expires: number } | undefined;
  let renew = false;
  return {
    token: async () => {
      if (renew || !held || held.expires - RENEW_MARGIN_MS <= now()) {
        const fresh = renew;
        renew = false;
        const value = await get(fresh);
        held = { value, expires: jwtExpiry(value) || now() + UNKNOWN_LIFE_MS };
      }
      return held.value;
    },
    onUnauthorized: () => {
      renew = true;
    },
  };
}

export interface LoginStatus {
  provider: string;
  /** "git": a Git host. The model gateway does not use this login. */
  kind?: "model" | "git";
  /** The DNS name of a Git host. */
  host?: string | null;
  /** A Git host: the rewrites of the gitconfig (Azure DevOps: one for each organization). Not there: the default rewrites. */
  gitRewrites?: { path: string; insteadOf: string[] }[];
  /** A Git host: the name and e-mail address for commits. Null or not there: sand sets no Git identity. */
  gitUser?: { name: string; email: string } | null;
  /** A Git host: why the identity is missing although there is a login (for example the Git host is down). */
  gitUserError?: string;
  /** "service": the control plane does the login flow. "upload": `sand` does it and uploads the result. */
  flow?: "service" | "upload";
  status: "none" | "ok" | "needs_login";
  updatedAt: string | null;
  lastError: string | null;
}

export interface UsageRow {
  day: string;
  sandboxId: string | null;
  provider: string;
  model: string;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

export interface SandboxUpdate {
  name?: string;
  backend?: string;
  /** Where the sandbox runs: the name of a computer, or an Azure region. */
  location?: string;
  state?: string;
  /** The endpoint ID of the connection program in the sandbox. */
  endpoint?: string | null;
  /** The command that opens the agent session. */
  command?: string[] | null;
  /** The name of the agent identity of the sandbox (see docs/agent-identity.md). Null: remove it. */
  identity?: string | null;
  /** 0.20.0: the opaque labels of a local sandbox (no "sand." key). They replace the labels of the record. */
  labels?: Record<string, string>;
  /**
   * (Preview.) For a local placement: "outside" if a proxy on this computer keeps the sandbox token.
   * The control plane accepts it only when the placement starts; then it is fixed.
   */
  credentials?: "outside" | "inside";
  /**
   * (0.9.6.) The repositories of the sandbox as keys (src/contract/repo.ts), from the Git remotes of its `--from`
   * checkouts. Never a URL: the control plane keeps only keys. The sessions of the sandbox take them if they have none.
   */
  repos?: { repo: string; baseBranch?: string }[];
}

/** An agent identity that the engineer can give to a sandbox. */
export interface IdentityInfo {
  name: string;
  blueprint: string;
  clientId: string;
  /** True: a sandbox on the computer of the engineer can use the identity. */
  local: boolean;
}

/** The record of a sandbox in the control plane. */
/**
 * The exact state of a sandbox on the control plane.
 * - creating: the control plane makes the sandbox.
 * - starting, stopping: a start or a stop is in progress.
 * - running: the sandbox runs.
 * - idle: Azure stopped the sandbox after a time with no activity, but the user did not stop it. The next exec,
 *   file request or terminal resumes it.
 * - stopped: the user (or a person or service with access) stopped the sandbox.
 * - suspended: the sandbox is paused (Docker only).
 * - retired: the sandbox has no compute; a start makes new compute from the saved state.
 * - moving: the sandbox moves to a different backend.
 * - failed: the backend reports a failure. lost: the backend does not have the sandbox.
 * - unknown: the backend reports a state that sand does not know. Never read it as stopped.
 */
export type CloudState =
  | "creating"
  | "starting"
  | "running"
  | "idle"
  | "stopping"
  | "stopped"
  | "suspended"
  | "retired"
  | "moving"
  | "failed"
  | "lost"
  | "unknown";

export interface CloudSandbox {
  sandboxId: string;
  name: string;
  backend: string;
  location: string;
  /** The exact state of the sandbox (see `CloudState`). */
  state: CloudState;
  endpoint: string | null;
  command: string[] | null;
  /** The placement that the control plane made. Null: the control plane has no placement of this sandbox. */
  cloud: {
    ref: string;
    generation: number;
    image: string;
    harness: string | null;
    /** The Docker host of the sandbox, when it has one. `image` since 0.31.0. */
    dockerHost?: { ref: string; createdAt?: string; image?: string; network?: string };
  } | null;
  /** The name of the agent identity. An old control plane does not give this field. */
  identity?: string | null;
  /** True: the sandbox holds no token (see docs/agent-identity.md). An old control plane does not give this field. */
  credentialsOutside?: boolean;
  /** Where the egress proxy is: "cloud", "local" (on the computer of the engineer), or null. Since 0.5.0. */
  credentialsProxy?: "cloud" | "local" | null;
  /** 0.20.0: the opaque labels of the sandbox. An old control plane does not give this field. */
  labels?: Record<string, string>;
  /** 0.20.0: when the sandbox was made. An old control plane does not give this field. */
  createdAt?: string;
  updatedAt: string;
}

export interface ServiceVersion {
  version: string;
  api: number;
  /** The oldest CLI that the service accepts. */
  minClient: string;
  /** The image recipe number that the service expects. */
  image: number;
  /** What the service needs from the other products (0.18.1 and later). */
  requires?: Record<string, { version: string; api: number }>;
  /** Capabilities advertised by `GET /v1/version`. */
  features?: string[];
}

/** The CLI gives the update note one time for each process. */
let noticed = false;

/** Do not give the update note in this process (the command is the update). */
export function noUpdateNote(): void {
  noticed = true;
}

const ERROR_CODES = ["not_found", "conflict", "invalid", "bad_state", "unsupported"] as const;

/** One hit of a search of the transcripts. */
export interface SessionSearchHit {
  sessionId: string;
  sessionTitle: string;
  itemId: string;
  kind: string;
  snippet: string;
  seq: number;
  updatedAt: string;
}

export class ControlClient {
  /** The token of the plain requests. It is renewed before it expires and after a 401 answer. */
  private readonly token: ReturnType<typeof renewingToken>;

  /**
   * `options.token`: a fixed bearer token in place of the Entra sign-in, for example the token of a computer of the
   * local agent (docs/host-agent.md). Then `settings.clientId` is not used.
   */
  constructor(private readonly settings: ControlSettings, options: { token?: string } = {}) {
    const fixed = options.token;
    this.token = fixed ? { token: async () => fixed, onUnauthorized: () => {} } : renewingToken((fresh) => entraToken(this.settings, fresh));
  }

  /**
   * (Preview.) The session API of the web app, with the token of this client. `sand chat` uses it, thus the
   * terminal client and the web chat use the same code. The token is renewed before it expires, and after a
   * 401 answer (see renewingToken).
   */
  sessionApi(): HttpApi {
    return new HttpApi({ baseUrl: this.url, ...renewingToken((fresh) => entraToken(this.settings, fresh)) });
  }

  /** The address of the service, with no "/" at the end. */
  get url(): string {
    return this.settings.url.replace(/\/+$/, "");
  }

  private call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.send(method, path, body === undefined ? undefined : JSON.stringify(body), "application/json").then(
      (response) => response.json() as Promise<T>,
    );
  }

  /** Send a request. Return the answer only if it is good. */
  private async send(method: string, path: string, body?: string | Uint8Array, type?: string): Promise<Response> {
    let bearer = await this.token.token();
    const send = () =>
      fetch(new URL(path, this.settings.url), {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          [CLIENT_HEADER]: `sand/${VERSION}`,
          ...(body === undefined || !type ? {} : { "content-type": type }),
        },
        body,
      });
    let response = await send();
    // 401: the token expired (a long command) or was revoked. Try once more with a new token.
    if (response.status === 401) {
      this.token.onUnauthorized();
      bearer = await this.token.token();
      response = await send();
    }
    // 503: the service moves the writer role to a different copy. This takes some seconds.
    for (const wait of [250, 1000, 3000]) {
      if (response.status !== 503) break;
      const header = Number(response.headers.get("retry-after"));
      await Bun.sleep(Math.max(wait, Number.isFinite(header) ? header * 1000 : 0));
      response = await send();
    }
    const service = response.headers.get(SERVICE_HEADER);
    // A control plane of a different "major.minor" (an older one does not check the CLI version): stop. The release
    // paths stay open, because "sand update" uses them.
    if (service && !sameRelease(service, VERSION) && !path.startsWith("/v1/release")) {
      throw new SandError("unsupported", `the control plane is sand ${service}, and this is sand ${VERSION}. The CLI and the control plane must have the same version. Run "sand update".`);
    }
    if (service && !noticed && compareVersions(service, VERSION) > 0) {
      noticed = true;
      console.error(`sand: note: the control plane is sand ${service}, and this is sand ${VERSION}. Run "sand update".`);
    }
    if (!response.ok) {
      // A body of JSON null (or not JSON) has no error object: use the HTTP status.
      const value = ((await response.json().catch(() => null)) ?? {}) as { error?: { code?: string; message?: string } };
      // The service tells the engineer what to do. Do not put more text around it.
      if (value.error?.code === "client_too_old" || value.error?.code === "client_too_new") throw new SandError("unsupported", value.error.message ?? "update sand");
      const code = ERROR_CODES.find((candidate) => candidate === value.error?.code) ?? "backend";
      throw new SandError(code, `the control plane refused "${method} ${path.split("?")[0]}": ${value.error?.message ?? response.status}`);
    }
    return response;
  }

  /** The versions of the service. This request needs no sign-in. */
  static async version(url: string, timeoutMs = 10_000): Promise<ServiceVersion> {
    const response = await fetch(new URL("/v1/version", url), { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new SandError("backend", `the control plane gave status ${response.status} for its version`);
    return (await response.json()) as ServiceVersion;
  }

  /** The release of `sand` that the control plane has. */
  release(): Promise<ReleaseManifest> {
    return this.call<ReleaseManifest>("GET", "/v1/release");
  }

  /** The program of that release for one target. The body is the program. */
  downloadRelease(target: ReleaseTarget): Promise<Response> {
    return this.send("GET", `/v1/release/${target}`);
  }

  me() {
    return this.call<{ user: { id: string; tenant: string; login: string } }>("GET", "/v1/me");
  }

  /** The MCP gateways of the deployment, and the admin catalog (docs/mcp.md). */
  async gateways(): Promise<{ gateways: GatewayInfo[]; catalog: Record<string, unknown> }> {
    return await this.call<{ gateways: GatewayInfo[]; catalog: Record<string, unknown> }>("GET", "/v1/gateways");
  }

  /** Store the personal key of a `personKey` gateway. The control plane seals it. */
  async putGatewayKey(name: string, key: string): Promise<void> {
    await this.call("PUT", `/v1/gateways/${encodeURIComponent(name)}/key`, { key });
  }

  async deleteGatewayKey(name: string): Promise<boolean> {
    return (await this.call<{ removed: boolean }>("DELETE", `/v1/gateways/${encodeURIComponent(name)}/key`)).removed;
  }

  /**
   * The logins path: the person's own (`/v1/logins`), or with `agent` the login of an agent owner that an administrator
   * makes (`/v1/admin/agent-logins/<identity>`, docs/agent-host.md section 12.1).
   */
  private loginBase(agent?: string): string {
    return agent ? `/v1/admin/agent-logins/${encodeURIComponent(agent)}` : "/v1/logins";
  }

  async logins(agent?: string): Promise<LoginStatus[]> {
    return (await this.call<{ logins: LoginStatus[] }>("GET", this.loginBase(agent))).logins;
  }

  async uploadLogin(provider: string, login: unknown, agent?: string): Promise<void> {
    await this.call("PUT", `${this.loginBase(agent)}/${provider}`, { login });
  }

  /** `status: "ok"`: the control plane completed the login with no step of the engineer (Azure DevOps, on-behalf-of). */
  startLogin(provider: string, agent?: string) {
    return this.call<{ status: "ok"; prompt?: undefined; ticket?: undefined } | { status?: undefined; prompt: { url: string; code?: string; intervalSeconds: number }; ticket: string }>(
      "POST",
      `${this.loginBase(agent)}/${provider}/start`,
    );
  }

  async pollLogin(provider: string, ticket: string, agent?: string): Promise<boolean> {
    return (await this.call<{ status: string }>("POST", `${this.loginBase(agent)}/${provider}/poll`, { ticket })).status === "ok";
  }

  async removeLogin(provider: string, agent?: string): Promise<void> {
    await this.call("DELETE", `${this.loginBase(agent)}/${provider}`);
  }

  /** The failed Git requests (docs/git.md, "Failed Git requests"). all: of all users (admin). */
  async gitFailures(filter: { request?: string; sandbox?: string; all?: boolean }): Promise<GitFailureView[]> {
    const query = new URLSearchParams();
    if (filter.request) query.set("request", filter.request);
    if (filter.sandbox) query.set("sandbox", filter.sandbox);
    const path = `${filter.all ? "/v1/admin/git-failures" : "/v1/git-failures"}${query.size > 0 ? `?${query}` : ""}`;
    return (await this.call<{ failures: GitFailureView[] }>("GET", path)).failures;
  }

  usage(days: number) {
    return this.call<{ since: string; usage: UsageRow[] }>("GET", `/v1/usage?days=${days}`);
  }

  /** With `fresh`, a sandbox with the credentials outside gets a new token and new rules. A control plane of version 0.4.0 does this always. */
  async sandboxToken(sandboxId: string, options?: { fresh?: boolean }): Promise<string> {
    const body = options?.fresh ? { fresh: true } : undefined;
    return (await this.call<{ token: string }>("POST", `/v1/sandboxes/${sandboxId}/token`, body)).token;
  }

  /**
   * The token request for a sandbox whose proxy is on this computer. `held` is the SHA-256 hash (hex)
   * of the token in the rules of the proxy now. The answer has the real token and the rules only if
   * the proxy must get new rules ("local"). Else the rules stay ("kept").
   */
  async sandboxRules(sandboxId: string, options: { fresh?: boolean; held: string | null }): Promise<LocalRulesAnswer> {
    const body = { proxy: "local", held: options.held, ...(options.fresh ? { fresh: true } : {}) };
    return this.call<LocalRulesAnswer>("POST", `/v1/sandboxes/${sandboxId}/token`, body);
  }

  /** The endpoint ID of the control plane for connections to sandboxes. Null: the service opens no terminals. */
  async linkEndpoint(): Promise<string | null> {
    return (await this.call<{ endpoint: string | null }>("GET", "/v1/link")).endpoint;
  }

  /** A challenge for the registration of a computer (docs/host-agent.md, section 4.4): the agent key signs it. */
  async computerChallenge(): Promise<string> {
    return (await this.call<{ challenge: string }>("POST", "/v1/computers/challenge", {})).challenge;
  }

  /** Register this computer for the local agent (docs/host-agent.md, section 4.4). The token is in this answer only. */
  registerComputer(input: { name: string; endpoint: string; platform: string; version: string; challenge: string; signature: string }) {
    return this.call<{ computer: { id: string; name: string }; token: string; controlEndpoint: string }>("POST", "/v1/computers", input);
  }

  /** With the token of a computer: revoke this computer (`sand host disable`). */
  async revokeOwnComputer(): Promise<void> {
    await this.call("DELETE", "/v1/computers/self");
  }

  /** Make or change the record of a sandbox. The web app shows the records. Fields that are not there stay. */
  async putSandbox(sandboxId: string, record: SandboxUpdate): Promise<void> {
    await this.call("PUT", `/v1/sandboxes/${sandboxId}`, record);
  }

  /**
   * Check one repository with the Git login of the engineer (`GET /v1/repositories/check`): its key, the Git host,
   * the login, whether the login can read it, and the address that a clone in a sandbox uses. Never a credential.
   */
  async checkRepository(repo: string): Promise<RepositoryCheck> {
    return this.call<RepositoryCheck>("GET", `/v1/repositories/check?repo=${encodeURIComponent(repo)}`);
  }

  /**
   * The selection of a person at creation (docs/repository-approvals.md, Q4): a read grant for this sandbox for each
   * key outside the repository list of the deployment (`POST /v1/git-grants`). Returns the keys that got a grant.
   */
  async selectionGrants(sandboxId: string, repos: string[]): Promise<{ repo: string; grant: string }[]> {
    return (await this.call<{ grants: { repo: string; grant: string }[] }>("POST", "/v1/git-grants", { sandboxId, repos })).grants;
  }

  /** The Git access requests of the person (`GET /v1/git-access`). */
  async gitAccessRequests(status = "open"): Promise<GitAccessRequestView[]> {
    return (await this.call<{ requests: GitAccessRequestView[] }>("GET", `/v1/git-access?status=${encodeURIComponent(status)}`)).requests;
  }

  /** Approve or deny a Git access request of a sandbox of the person (`POST /v1/git-access/{id}`). */
  async decideGitAccess(id: string, decision: "approve" | "deny"): Promise<{ request: GitAccessRequestView; grant: GitGrantView | null }> {
    return this.call("POST", `/v1/git-access/${encodeURIComponent(id)}`, { decision });
  }

  /** The live Git grants of the person; `sandbox`: an ID, a name or an ID prefix (`GET /v1/git-grants`). */
  async gitGrants(sandbox?: string): Promise<GitGrantView[]> {
    const query = sandbox ? `?sandbox=${encodeURIComponent(sandbox)}` : "";
    return (await this.call<{ grants: GitGrantView[] }>("GET", `/v1/git-grants${query}`)).grants;
  }

  /** End a Git grant of the person (`DELETE /v1/git-grants/{id}`). */
  async revokeGitGrant(id: string): Promise<GitGrantView> {
    return (await this.call<{ grant: GitGrantView }>("DELETE", `/v1/git-grants/${encodeURIComponent(id)}`)).grant;
  }

  /** The records of the sandboxes of the engineer. */
  async sandboxes(): Promise<CloudSandbox[]> {
    return (await this.call<{ sandboxes: CloudSandbox[] }>("GET", "/v1/sandboxes")).sandboxes;
  }

  /** 0.20.0: set (a text) and remove (null) labels of a sandbox. The answer has all its labels. */
  async patchSandboxLabels(sandboxId: string, labels: Record<string, string | null>): Promise<Record<string, string>> {
    return (await this.call<{ sandbox: CloudSandbox }>("PATCH", `/v1/sandboxes/${sandboxId}`, { labels })).sandbox.labels ?? {};
  }

  async getSandbox(sandboxId: string): Promise<CloudSandbox> {
    return (await this.call<{ sandbox: CloudSandbox }>("GET", `/v1/sandboxes/${sandboxId}`)).sandbox;
  }

  /** (Preview.) The sessions of the engineer, the newest first. */
  async sessions(filter: { archived?: boolean; limit?: number; sandboxId?: string } = {}): Promise<Session[]> {
    const query = new URLSearchParams();
    if (filter.archived) query.set("archived", "1");
    if (filter.limit !== undefined) query.set("limit", String(filter.limit));
    if (filter.sandboxId) query.set("sandbox", filter.sandboxId);
    return (await this.call<{ sessions: Session[] }>("GET", `/v1/sessions?${query}`)).sessions;
  }

  /** (Preview.) Make a chat session. With `sandboxId`, the bridge in that sandbox runs it. */
  async createSession(body: { harness: string; backend: string; sandboxId?: string; title?: string; prompt?: string; model?: string; approvalMode?: ApprovalMode; repos?: { repo: string; baseBranch?: string }[]; questions?: QuestionsInput }): Promise<Session> {
    return (await this.call<{ session: Session }>("POST", "/v1/sessions", { ...body, approvalMode: body.approvalMode ?? "auto", clientRequestId: crypto.randomUUID() })).session;
  }

  /** E6: change the question route of a session (docs/elicitation.md, section 3.4). */
  async setSessionQuestions(id: string, questions: QuestionsInput): Promise<Session> {
    return (await this.call<{ session: Session }>("PATCH", `/v1/sessions/${encodeURIComponent(id)}`, { questions })).session;
  }

  /** E6: give an open request of a `parent` session to the owner. */
  async escalateRequest(id: string, requestId: string, note?: string): Promise<void> {
    await this.call("POST", `/v1/sessions/${encodeURIComponent(id)}/requests/${encodeURIComponent(requestId)}/escalate`, {
      clientRequestId: crypto.randomUUID(), ...(note ? { note } : {}),
    });
  }

  /** (Preview.) One session: the record and the newest items. */
  session(id: string): Promise<{ session: Session; queue: Prompt[]; bridge: boolean; items: { item: Item }[] }> {
    return this.call("GET", `/v1/sessions/${encodeURIComponent(id)}`);
  }

  /** (Preview.) The items of a session, the oldest first. */
  async sessionItems(id: string, limit = 2000): Promise<Item[]> {
    const answer = await this.call<{ items: { item: Item }[] }>("GET", `/v1/sessions/${encodeURIComponent(id)}/items?limit=${limit}`);
    return answer.items.map((entry) => entry.item);
  }

  /** (Preview.) Search the transcripts of the sessions of the engineer. */
  async searchSessions(query: string, limit?: number): Promise<SessionSearchHit[]> {
    const params = new URLSearchParams({ q: query });
    if (limit !== undefined) params.set("limit", String(limit));
    return (await this.call<{ hits: SessionSearchHit[] }>("GET", `/v1/search?${params}`)).hits;
  }

  /** The agent identities that the engineer can give to a sandbox. */
  async identities(): Promise<IdentityInfo[]> {
    return (await this.call<{ identities: IdentityInfo[] }>("GET", "/v1/identities")).identities;
  }

  /** The feed catalog of the deployment (docs/package-feeds.md). A control plane before 0.24.0: 404. */
  async feedCatalog(): Promise<CatalogFeedView[]> {
    return (await this.call<{ feeds: CatalogFeedView[] }>("GET", "/v1/feeds")).feeds;
  }

  /** The effective feed set of a sandbox (`sand feeds`). */
  async sandboxFeeds(sandboxId: string): Promise<SandboxFeeds> {
    return this.call<SandboxFeeds>("GET", `/v1/sandboxes/${sandboxId}/feeds`);
  }

  /**
   * The agent identity of a sandbox, and if its credentials stay outside the sandbox.
   * No record in the control plane: no identity, and the credentials are in the sandbox.
   */
  async sandboxAccess(sandboxId: string): Promise<SandboxAccess> {
    try {
      const sandbox = await this.getSandbox(sandboxId);
      const credentialsOutside = sandbox.credentialsOutside === true;
      const proxy = sandbox.credentialsProxy !== undefined ? sandbox.credentialsProxy : credentialsOutside ? "cloud" : null;
      const mcp = sandbox as { mcpRelays?: string[]; mcpGateways?: string[]; mcpCatalog?: SandboxAccess["mcpCatalog"]; maxContextWindow?: number | null };
      return {
        identity: sandbox.identity ?? null, credentialsOutside, proxy,
        ...(mcp.mcpRelays ? { mcpRelays: mcp.mcpRelays } : {}),
        ...(mcp.mcpGateways ? { mcpGateways: mcp.mcpGateways } : {}),
        ...(mcp.mcpCatalog ? { mcpCatalog: mcp.mcpCatalog } : {}),
        ...(mcp.maxContextWindow !== undefined ? { maxContextWindow: mcp.maxContextWindow } : {}),
      };
    } catch (error) {
      if (error instanceof SandError && error.code === "not_found") return { identity: null, credentialsOutside: false, proxy: null };
      throw error;
    }
  }

  /** Ask the control plane to make a cloud sandbox. */
  async createSandbox(request: {
    sandboxId: string;
    generation: number;
    name: string;
    image: string;
    harness?: string;
    /** The agent identity. The control plane gives it to the sandbox when it makes the record. */
    identity?: string;
    spec?: Record<string, unknown>;
  }): Promise<CloudSandbox> {
    return (await this.call<{ sandbox: CloudSandbox }>("POST", "/v1/sandboxes", request)).sandbox;
  }

  async execSandbox(sandboxId: string, request: ExecRequest): Promise<ExecResult> {
    const result = await this.call<{ exitCode: number; stdout: string; stderr: string }>("POST", `/v1/sandboxes/${sandboxId}/exec`, {
      ...request,
      stdin: request.stdin ? Buffer.from(request.stdin).toString("base64") : undefined,
    });
    return {
      exitCode: result.exitCode,
      stdout: new Uint8Array(Buffer.from(result.stdout, "base64")),
      stderr: new Uint8Array(Buffer.from(result.stderr, "base64")),
    };
  }

  async putSandboxFile(sandboxId: string, path: string, data: Uint8Array, mode?: number): Promise<void> {
    const query = `path=${encodeURIComponent(path)}${mode === undefined ? "" : `&mode=${mode}`}`;
    await this.send("PUT", `/v1/sandboxes/${sandboxId}/file?${query}`, data, "application/octet-stream");
  }

  async getSandboxFile(sandboxId: string, path: string): Promise<Uint8Array> {
    const response = await this.send("GET", `/v1/sandboxes/${sandboxId}/file?path=${encodeURIComponent(path)}`);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** The archive of /workspace and /state, for a move. */
  /**
   * Before a move: the control plane holds the queue of the chat session of the sandbox, waits for the turn to end,
   * takes the final checkpoint, and stops the harness. `abort`: release the queue again.
   */
  async releaseSandbox(sandboxId: string, options: { interrupt?: boolean; abort?: boolean; waitSeconds?: number } = {}): Promise<{ sessionId: string | null; checkpoint: { id: string; at: string } | null }> {
    return (await this.call("POST", `/v1/sandboxes/${sandboxId}/release`, options)) as { sessionId: string | null; checkpoint: { id: string; at: string } | null };
  }

  /** `sand keep`: true, the automatic retirement skips the sandbox; false, it does not. */
  async keepSandbox(sandboxId: string, keep: boolean): Promise<void> {
    await this.call("PUT", `/v1/sandboxes/${sandboxId}/keep`, { keep });
  }

  /** Retire the compute of a cloud sandbox and keep the work: the final checkpoint, then the removal of the compute. */
  async retireSandbox(sandboxId: string, options: { interrupt?: boolean; waitSeconds?: number } = {}): Promise<{ sessionId: string | null; checkpoint: { id: string; at: string } | null }> {
    return (await this.call("POST", `/v1/sandboxes/${sandboxId}/retire`, options)) as { sessionId: string | null; checkpoint: { id: string; at: string } | null };
  }

  /** `sand roll --hold` / `--allow`: the control plane does (not) move the sandbox to a new image by itself. */
  async holdRoll(sandboxId: string, hold: boolean): Promise<void> {
    await this.call("PUT", `/v1/sandboxes/${sandboxId}/roll`, { hold });
  }

  /** New compute on the current image now, with the work (the final checkpoint first). */
  async rollSandbox(sandboxId: string, options: { interrupt?: boolean; waitSeconds?: number } = {}): Promise<{ checkpoint: { id: string; at: string } | null; image: number }> {
    return (await this.call("POST", `/v1/sandboxes/${sandboxId}/roll`, options)) as { checkpoint: { id: string; at: string } | null; image: number };
  }

  async sandboxAction(sandboxId: string, action: "stop" | "start"): Promise<void> {
    await this.call("POST", `/v1/sandboxes/${sandboxId}/${action}`, {});
  }

  /** Remove the cloud placement. The record and the tokens of the sandbox stay. */
  async removePlacement(sandboxId: string, keepState: boolean): Promise<void> {
    await this.call("DELETE", `/v1/sandboxes/${sandboxId}/placement${keepState ? "?keepState=1" : ""}`);
  }

  /** Revoke the tokens of the sandbox and remove its record. */
  async revokeSandbox(sandboxId: string): Promise<number> {
    return (await this.call<{ revoked: number }>("DELETE", `/v1/sandboxes/${sandboxId}`)).revoked;
  }
}
