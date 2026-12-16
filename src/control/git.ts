import type { GitPolicy } from "./agents.ts";
import type { GitHubApp } from "./github-app.ts";
import { repoKey } from "../contract/repo.ts";
import { LoginExpired, type LoginPrompt, type LoginResult, type ProviderAdapter, type StartedLogin } from "./provider.ts";

/**
 * Git hosts (see docs/git.md).
 *
 * A sandbox gets no Git token. Git in the sandbox sends its requests to the
 * Git proxy of the control plane with the sandbox token. The proxy adds the
 * login of the engineer for the Git host and sends the request on.
 *
 * A Git host is also a provider adapter, thus its login is in the same vault
 * as the model logins and the same refresh job keeps it fresh.
 */
export interface GitHost<Login = unknown, Pending = unknown> extends ProviderAdapter<Login, Pending> {
  /** The DNS name in a Git address, for example "github.com". */
  readonly host: string;
  /** The address that gets the Git requests. Default: "https://<host>". */
  readonly upstream: string;
  /** The value of the "Authorization" header for a Git request with this login. */
  authorization(login: Login): string;
  /**
   * The second credential: the installation tokens of an App, for a sandbox whose agent identity
   * has a Git policy for this host (preview). Not there: such a sandbox gets no Git access to the host.
   */
  readonly app?: GitAppCredential;
  /** The named Apps of the host, by name (see docs/git.md, "More than one App"). A Git policy with "app" uses one of them. */
  readonly apps?: Readonly<Record<string, GitAppCredential>>;
  /** The repositories that this login can use, the last push first. Not there: the host gives no list. */
  listRepositories?(login: Login): Promise<RepositoryInfo[]>;
  /** The name and the e-mail address for the commits of this login. Not there: sand sets no Git identity. */
  account?(login: Login): Promise<GitAccount>;
  /**
   * The repository path at the upstream for the repository path of a proxy address. Null: the proxy refuses the
   * path (404). Not there: the same path.
   */
  upstreamPath?(repository: string): string | null;
  /**
   * The rewrites of the gitconfig in the sandbox. Not there: `<host>/` for `https://<host>/`, `git@<host>:` and
   * `ssh://git@<host>/`.
   */
  rewrites?(): GitRewrite[];
}

/** One rewrite of the gitconfig: the URLs that begin with a prefix of `insteadOf` go to `<proxy>/<path>`. */
export interface GitRewrite {
  /** The path after "/git/" of the proxy, with "/" at the end. For example "dev.azure.com/contoso/". */
  path: string;
  insteadOf: string[];
}

/** The Git identity of a person: `user.name` and `user.email` in the gitconfig of the sandbox. */
export interface GitAccount {
  name: string;
  email: string;
}

/** A repository that a person can use. */
export interface RepositoryInfo {
  /** "owner/name". */
  fullName: string;
  private: boolean;
  /** ISO 8601, or null. */
  pushedAt: string | null;
  /** True: not on the repository list of the deployment (`GET /v1/repositories`, docs/repository-approvals.md). */
  outsideList?: boolean;
}

/** The pattern of "owner/name" on a Git host. */
export const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * A GitHub login (the account name). Enterprise Managed Users have names with an underscore,
 * such as "name_shortcode", so the underscore is allowed. Spaces, "@", brackets and over 64 characters are not.
 */
export const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/;

/** An App credential of a Git host: a GitHub App, or a managed identity for Azure DevOps. */
export interface GitAppCredential {
  /** The name of the credential type in the audit record. Not there: "installation" (a GitHub App). */
  readonly kind?: string;
  /** The value of the "Authorization" header for a Git request of the identity. The caller checks the policy first. */
  authorization(identity: string, repository: string, policy: GitPolicy): Promise<string>;
  /** The Git host refused this "Authorization" header (401). The next call of authorization() must not give it again. */
  refused(authorization: string): Promise<void>;
}

/** One Git request of the smart HTTP protocol. */
export interface GitRequest {
  host: string;
  /** For example "owner/name.git". */
  repository: string;
  /** For example "info/refs" or "git-upload-pack". */
  operation: string;
  /** True if the request can change the repository. */
  write: boolean;
}

const OPERATION = /^(.+?)\/(info\/refs|git-upload-pack|git-receive-pack)$/;
/** A part of a repository path. `%20` is permitted: Azure DevOps projects and repositories can have spaces. */
const SEGMENT = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]|%20)*$/;

/**
 * Read the path "/git/<host>/<repository>/<operation>". Null if the path is
 * not a Git request that the proxy permits. The proxy permits only the
 * operations of clone, fetch and push.
 */
/**
 * The branches that a push through the proxy never changes: main, master, and the default branch of the repository.
 * The agent must push another branch and open a pull request. An empty repository has no protected branch.
 */
export const PROTECTED_BRANCHES: readonly string[] = ["main", "master"];

/** One ref update of a push. A delete has the new ID 0000... */
export interface RefUpdate {
  old: string;
  new: string;
  ref: string;
}

const PKT_TEXT = new TextDecoder("latin1");

/**
 * The commands of a receive-pack request: the pkt-lines before the first flush packet.
 * Null: the request has a format that this function does not know (for example a signed push).
 */
export function receivePackCommands(body: Uint8Array): { updates: RefUpdate[]; capabilities: string[] } | null {
  const updates: RefUpdate[] = [];
  let capabilities: string[] = [];
  let at = 0;
  for (;;) {
    if (at + 4 > body.length) return null;
    const length = Number.parseInt(PKT_TEXT.decode(body.subarray(at, at + 4)), 16);
    if (!Number.isInteger(length)) return null;
    if (length === 0) break;
    if (length < 4 || at + length > body.length) return null;
    let line = PKT_TEXT.decode(body.subarray(at + 4, at + length));
    at += length;
    if (line.endsWith("\n")) line = line.slice(0, -1);
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      if (updates.length === 0) capabilities = line.slice(nul + 1).split(" ").filter(Boolean);
      line = line.slice(0, nul);
    }
    if (line.startsWith("shallow ")) continue;
    const match = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (refs\/\S+)$/.exec(line);
    if (!match) return null;
    updates.push({ old: match[1]!, new: match[2]!, ref: match[3]! });
  }
  return updates.length > 0 ? { updates, capabilities } : null;
}

/**
 * The probe of Git before a large push: a POST to git-receive-pack with only a flush packet. Git sends it before a
 * request body larger than http.postBuffer (1 MiB), which goes in chunks. The probe changes no ref.
 */
export function isPushProbe(body: Uint8Array): boolean {
  return body.length === 4 && PKT_TEXT.decode(body) === "0000";
}

/** The headers of a Git host answer that identify the request at the Git host (Azure DevOps, GitHub, Azure Front Door). */
const UPSTREAM_ID_HEADERS = ["activityid", "x-vss-e2eid", "x-tfs-session", "x-github-request-id", "x-ms-request-id", "x-msedge-ref"];

/**
 * The facts of a refusal of the Git host that can go into an audit record: the status, the request IDs of the host, and
 * the error code of Azure DevOps (TF... or VS..., from x-tfs-serviceerror). Never the body, never the text of the error.
 */
export function upstreamFacts(status: number, headers: Headers): { status: number; code?: string; ids: Record<string, string> } {
  const ids: Record<string, string> = {};
  for (const name of UPSTREAM_ID_HEADERS) {
    const value = headers.get(name);
    if (value && /^[\w.:\-=/ +]{1,200}$/.test(value)) ids[name] = value;
  }
  const code = /\b(TF\d{5,6}|VS\d{5,6})\b/.exec(decodeURIComponentSafe(headers.get("x-tfs-serviceerror") ?? ""))?.[1];
  return { status, ...(code ? { code } : {}), ids };
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The branch of HEAD, and whether the repository has no refs, from an upload-pack advertisement (protocol version 0). */
export function advertisedHead(advertisement: Uint8Array): { head: string | null; empty: boolean } {
  const text = PKT_TEXT.decode(advertisement);
  const head = /symref=HEAD:refs\/heads\/([^\s\0]+)/.exec(text)?.[1] ?? null;
  return { head, empty: text.includes(" capabilities^{}") };
}

/** The updates of a push that change a protected branch. `head`: the default branch, if known. */
export function protectedUpdates(updates: RefUpdate[], repository: { head: string | null; empty: boolean }): RefUpdate[] {
  if (repository.empty) return [];
  const names = new Set([...PROTECTED_BRANCHES, ...(repository.head ? [repository.head] : [])].map((name) => name.toLowerCase()));
  return updates.filter((update) => update.ref.startsWith("refs/heads/") && names.has(update.ref.slice(11).toLowerCase()));
}

function packet(data: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode((data.length + 4).toString(16).padStart(4, "0"));
  const out = new Uint8Array(head.length + data.length);
  out.set(head);
  out.set(data, head.length);
  return out;
}

function joinBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * The answer of the Git host to a refused push, as receive-pack gives it: each branch "ng" with the reason, and
 * the message on the progress channel ("remote: ..."). Git then shows "[remote rejected]" and the reason.
 * Null: the client asked for no report, thus the proxy answers with an HTTP error.
 */
export function refusedPush(
  updates: RefUpdate[],
  refused: RefUpdate[],
  capabilities: string[],
  message: string,
  reason = "protected branch: push another branch and open a pull request",
  other = "another branch of this push is protected",
): Uint8Array | null {
  if (!capabilities.includes("report-status") && !capabilities.includes("report-status-v2")) return null;
  const encode = (text: string) => new TextEncoder().encode(text);
  const blocked = new Set(refused.map((update) => update.ref));
  const report = joinBytes([
    packet(encode("unpack ok\n")),
    ...updates.map((update) =>
      packet(encode(`ng ${update.ref} ${blocked.has(update.ref) ? reason : other}\n`)),
    ),
    encode("0000"),
  ]);
  const sideband = capabilities.includes("side-band-64k") ? 65515 : capabilities.includes("side-band") ? 995 : 0;
  if (sideband === 0) return report;
  const band = (channel: number, data: Uint8Array) => {
    const parts: Uint8Array[] = [];
    for (let at = 0; at < data.length; at += sideband) parts.push(packet(joinBytes([new Uint8Array([channel]), data.subarray(at, at + sideband)])));
    return joinBytes(parts);
  };
  return joinBytes([band(2, encode(`sand: ${message}\n`)), band(1, report), encode("0000")]);
}

export function parseGitPath(pathname: string, search: URLSearchParams): GitRequest | null {
  const [, root, host, ...rest] = pathname.split("/");
  if (root !== "git" || !host || rest.length < 2) return null;
  const match = OPERATION.exec(rest.join("/"));
  if (!match) return null;
  const [, repository, operation] = match as unknown as [string, string, string];
  if (!repository.split("/").every((segment) => SEGMENT.test(segment))) return null;
  const service = search.get("service");
  if (operation === "info/refs" && service !== "git-upload-pack" && service !== "git-receive-pack") return null;
  return { host, repository, operation, write: (operation === "info/refs" ? service : operation) === "git-receive-pack" };
}

/**
 * The repository key of a read of the Git proxy (R13): the host of the Git host and the repository path at it
 * (`org/repo.git`; Azure DevOps: `org/project/_git/repo`). GitHub: `owner/name`; another host: `<host>/<path>`.
 * Null: no key. Never a URL: the key has no credential.
 */
export function gitReadKey(host: string, repository: string): string | null {
  return repoKey(`https://${host}/${repository}`);
}

// ---------- GitHub ----------

export interface GitHubLogin {
  access: string;
  /** Not there: the access token has no end (the GitHub App does not use tokens that expire). */
  refresh?: string;
  /** Milliseconds since 1970. */
  expires?: number;
}

export interface GitHubOptions {
  /** The client ID of the GitHub App. The App must permit the device flow. */
  clientId: string;
  /** GitHub needs it for a refresh if the App does not permit a refresh without it. */
  clientSecret?: string;
  /** Default: "github.com". A GitHub Enterprise Server has a different name. */
  host?: string;
  /** For tests: the address of the login endpoints and of the Git requests. */
  upstream?: string;
  /** The address of the REST API. Default: https://api.github.com, or <upstream>/api/v3 for a GitHub Enterprise Server. */
  api?: string;
  /** The installation tokens of the same GitHub App, for the agent identities with a Git policy. */
  app?: GitHubApp;
  /** The named GitHub Apps of the host, by name, for the Git policies with "app". */
  apps?: Record<string, GitHubApp>;
  now?: () => Date;
}

interface TokenAnswer {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/** Refresh this long before the access token expires. */
const REFRESH_AHEAD_MS = 60 * 60 * 1000;

/**
 * GitHub with the user tokens of a GitHub App.
 *
 * The engineer approves the App one time (device flow). The token has the
 * permissions of the engineer, limited to the repositories where the App is
 * installed. GitHub shows the engineer as the person who pushed. No engineer
 * makes a personal access token.
 */
export class GitHubHost implements GitHost<GitHubLogin, { device: string }> {
  readonly name = "github";
  readonly host: string;
  readonly upstream: string;
  readonly app?: GitHubApp;
  readonly apps: Readonly<Record<string, GitHubApp>>;
  private readonly now: () => Date;

  constructor(private readonly options: GitHubOptions) {
    this.host = options.host ?? "github.com";
    this.app = options.app;
    this.apps = { ...options.apps };
    this.upstream = (options.upstream ?? `https://${this.host}`).replace(/\/+$/, "");
    this.now = options.now ?? (() => new Date());
  }

  private async post(path: string, form: Record<string, string>): Promise<TokenAnswer & Record<string, unknown>> {
    const response = await fetch(`${this.upstream}${path}`, {
      method: "POST",
      headers: { accept: "application/json" },
      body: new URLSearchParams({ client_id: this.options.clientId, ...form }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`${this.host} refused the login request: HTTP ${response.status}`);
    return (await response.json()) as TokenAnswer & Record<string, unknown>;
  }

  private result(answer: TokenAnswer): LoginResult<GitHubLogin> {
    if (!answer.access_token) throw new Error(`${this.host} gave no token: ${answer.error_description ?? answer.error ?? ""}`);
    if (!answer.refresh_token || !answer.expires_in) return { login: { access: answer.access_token }, refreshAt: null };
    const expires = this.now().getTime() + answer.expires_in * 1000;
    return {
      login: { access: answer.access_token, refresh: answer.refresh_token, expires },
      refreshAt: new Date(expires - REFRESH_AHEAD_MS),
    };
  }

  async startLogin(): Promise<StartedLogin<GitHubLogin, { device: string }>> {
    const answer = (await this.post("/login/device/code", {})) as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      interval?: number;
      error_description?: string;
    };
    if (!answer.device_code || !answer.user_code || !answer.verification_uri) {
      throw new Error(`${this.host} did not start the login: ${answer.error_description ?? "is the device flow of the GitHub App on?"}`);
    }
    return {
      prompt: { url: answer.verification_uri, code: answer.user_code, needsInput: false, intervalSeconds: answer.interval ?? 5 },
      pending: { device: answer.device_code },
    };
  }

  async pollLogin(pending: { device: string }): Promise<LoginResult<GitHubLogin> | null> {
    const answer = await this.post("/login/oauth/access_token", {
      device_code: pending.device,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (answer.error === "authorization_pending" || answer.error === "slow_down") return null;
    return this.result(answer);
  }

  async refresh(login: GitHubLogin): Promise<LoginResult<GitHubLogin>> {
    if (!login.refresh) return { login, refreshAt: null };
    const form: Record<string, string> = { grant_type: "refresh_token", refresh_token: login.refresh };
    if (this.options.clientSecret) form.client_secret = this.options.clientSecret;
    const answer = await this.post("/login/oauth/access_token", form);
    // GitHub gives these errors for a refresh token that is old, used or revoked.
    if (answer.error === "bad_refresh_token" || answer.error === "unauthorized_client") {
      throw new LoginExpired(answer.error_description ?? answer.error);
    }
    return this.result(answer);
  }

  authorization(login: GitHubLogin): string {
    return `Basic ${Buffer.from(`x-access-token:${login.access}`).toString("base64")}`;
  }

  /**
   * The repositories of the user token. GitHub limits a user token of a GitHub App to the repositories
   * where the App is installed and the person has access. At most 300, the last push first.
   */
  /** The address of the REST API. */
  private get api(): string {
    return (this.options.api ?? (this.host === "github.com" ? "https://api.github.com" : `${this.upstream}/api/v3`)).replace(/\/+$/, "");
  }

  /**
   * The account of the user token (`GET /user`). The e-mail address is the noreply address of the account,
   * thus no private address goes into a commit. The name is the profile name, or the login if there is none.
   */
  async account(login: GitHubLogin): Promise<GitAccount> {
    const response = await fetch(`${this.api}/user`, {
      headers: { authorization: `Bearer ${login.access}`, accept: "application/vnd.github+json", "user-agent": "sand" },
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 401) throw new Error("the GitHub login expired; sign in again");
    if (!response.ok) throw new Error(`${this.host} did not give the account: HTTP ${response.status}`);
    const user = (await response.json()) as { id?: unknown; login?: unknown; name?: unknown };
    if (typeof user.id !== "number" || typeof user.login !== "string" || !LOGIN_PATTERN.test(user.login)) {
      throw new Error(`${this.host} gave an account with no id or login`);
    }
    const name = typeof user.name === "string" && user.name.trim() ? user.name.trim() : user.login;
    return { name, email: `${user.id}+${user.login}@users.noreply.${this.host}` };
  }

  async listRepositories(login: GitHubLogin): Promise<RepositoryInfo[]> {
    const api = this.api;
    const all: RepositoryInfo[] = [];
    for (let page = 1; page <= 3; page++) {
      const response = await fetch(`${api}/user/repos?per_page=100&sort=pushed&page=${page}`, {
        headers: { authorization: `Bearer ${login.access}`, accept: "application/vnd.github+json", "user-agent": "sand" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`${this.host} did not give the repositories: HTTP ${response.status}`);
      const items = (await response.json()) as { full_name?: unknown; private?: unknown; pushed_at?: unknown }[];
      for (const item of items) {
        if (typeof item.full_name !== "string" || !REPOSITORY_PATTERN.test(item.full_name)) continue;
        all.push({ fullName: item.full_name, private: item.private === true, pushedAt: typeof item.pushed_at === "string" ? item.pushed_at : null });
      }
      if (items.length < 100) break;
    }
    return all;
  }
}
