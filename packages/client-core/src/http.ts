// The real client of the control plane (docs/ui-plan.md, phase 3, step 1): REST commands with a
// `clientRequestId`, and the SSE streams with `Last-Event-ID` and reconnect. No DOM and no framework code:
// the tests of the repository root run it against an in-process control plane.
import type {
  ModelChoices,
  ApprovalMode,
  RepositoryCheck,
  Account, AdminUser, Backend, BridgeStart, Computer, StartedLogin, NewSessionInput, ProviderLogin, ReleaseDownload, ReleaseInfo, SandboxChoice, SandboxInfo, SandboxOverview, RequestDecision, OpenRequest, SearchHit, SessionSnapshot, SessionSummary,
  StreamEvent, TerminalCommand, TerminalConnection, TerminalHandlers,
} from "./types.ts";
import { ApiError, type PromptReceipt, type PromptWaitAnswer, type RepositoryList, type SandApi, type SessionFilter, type ServiceGrant, type ServiceList, type TeamsNotifySettings, type NotifyEvent } from "./api.ts";
import { readSse } from "./sse.ts";
import { ALWAYS_ACTIVE, whenActive, type ActivityGate } from "./page-activity.ts";
import type { ActivityPage } from "./activity.ts";
import { SessionConverter, toBackend, toSearchHit, toSummary, type WireFrame, type WireSearchHit, type WireSession, type WireSnapshot } from "./wire.ts";

export interface HttpApiOptions {
  /** The origin of the control plane, for example "https://sand.example.com". Empty: the same origin. */
  baseUrl?: string;
  /** The access token of the person (Entra). Null: no `Authorization` header. */
  token: () => Promise<string | null>;
  fetch?: (request: Request) => Promise<Response>;
  /** The waits between two attempts to connect a stream, in ms. The last value repeats. */
  retryMs?: number[];
  /** The attempts of one command when the network fails or the control plane gives 5xx. Default 3. */
  commandAttempts?: number;
  /** The harnesses that the New session page shows. The control plane has no list yet. */
  harnesses?: { id: string; label: string }[];
  /** Called when a sign-out is asked. The sign-in code clears its tokens. */
  onSignOut?: () => Promise<void> | void;
  /** Called when the control plane answers 401: the token is not valid. The sign-in code can start a new sign-in. */
  onUnauthorized?: () => void;
  /** Opens a WebSocket. Default: the global `WebSocket`. */
  webSocket?: (url: string) => WebSocket;
  /**
   * Is the page in use? While it is not, the streams are closed; they connect again (with `Last-Event-ID`) when it is.
   * Default: always in use. The web app gives the gate of the page (@sand/ui-session, lib/page-activity.ts).
   */
  activity?: ActivityGate;
}

/** A sandbox record as `GET /v1/sandboxes` sends it (the fields that the UI uses). */
interface WireSandbox {
  sandboxId: string;
  name: string;
  backend: string;
  location?: string;
  state: string;
  endpoint: string | null;
  command: string[] | null;
  cloud?: { harness?: string | null } | null;
  /** 0.20.0; an older control plane does not give them. */
  labels?: Record<string, string>;
  createdAt?: string;
  updatedAt: string;
}

const DEFAULT_RETRY = [250, 1000, 2000, 5000, 10000];

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });

export class HttpApi implements SandApi {
  private readonly base: string;
  private readonly doFetch: (request: Request) => Promise<Response>;
  private readonly retryMs: number[];
  private readonly attempts: number;
  /** The converter of each session that a page opened. The snapshot and the stream must use the same one. */
  private readonly converters = new Map<string, SessionConverter>();

  constructor(private readonly options: HttpApiOptions) {
    this.base = (options.baseUrl ?? "").replace(/\/$/, "");
    this.doFetch = options.fetch ?? ((request) => fetch(request));
    this.retryMs = options.retryMs ?? DEFAULT_RETRY;
    this.attempts = options.commandAttempts ?? 3;
  }


  // ---------------------------------------------------------------- the transport

  private async request(method: string, path: string, body?: unknown, init: { headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Response> {
    const token = await this.options.token();
    const headers: Record<string, string> = { ...init.headers };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await this.doFetch(new Request(`${this.base}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: init.signal,
    }));
    if (response.status === 401) this.options.onUnauthorized?.();
    return response;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.request(method, path, body);
    if (!response.ok) throw await errorOf(response);
    return (await response.json()) as T;
  }

  /**
   * A command with a `clientRequestId`. The same ID goes with each attempt, thus the control plane does the
   * command one time only, also when an answer went missing.
   */
  private async command<T>(method: string, path: string, body: Record<string, unknown>): Promise<T> {
    const withId = { clientRequestId: crypto.randomUUID(), ...body };
    let last: unknown;
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      let response: Response;
      try {
        response = await this.request(method, path, withId);
      } catch (error) {
        last = error;
        continue;
      }
      if (response.status >= 500) {
        last = await errorOf(response);
        continue;
      }
      if (!response.ok) throw await errorOf(response);
      return (await response.json()) as T;
    }
    throw last instanceof Error ? last : new Error(String(last));
  }

  /**
   * Keep one stream open: connect, read, and connect again after an error or an end, with the waits of
   * `retryMs`. `cursor` gives the `Last-Event-ID` of each connect. `onFrame` returns false to stop.
   * While the page is out of use (`options.activity`), the stream is closed; it connects again at once when the page
   * is in use again.
   */
  private stream(path: string, cursor: () => number | undefined, onFrame: (frame: WireFrame) => boolean | void, onConnect?: () => void): () => void {
    const abort = new AbortController();
    const signal = abort.signal;
    const gate = this.options.activity ?? ALWAYS_ACTIVE;
    void (async () => {
      let failures = 0;
      while (!signal.aborted) {
        await whenActive(gate, signal);
        if (signal.aborted) return;
        let stop = false;
        let paused = false;
        // One connection. It ends when the whole stream stops, or when the page goes out of use.
        const attempt = new AbortController();
        const end = () => attempt.abort();
        signal.addEventListener("abort", end, { once: true });
        const off = gate.subscribe(() => {
          if (gate.active()) return;
          paused = true;
          attempt.abort();
        });
        try {
          const at = cursor();
          const response = await this.request("GET", path, undefined, { signal: attempt.signal, headers: at === undefined ? {} : { "last-event-id": String(at) } });
          if (response.status === 401 || response.status === 403 || response.status === 404) {
            // Not a network failure: a new attempt gets the same answer.
            await response.body?.cancel();
            return;
          }
          if (!response.ok || !response.body) throw await errorOf(response);
          failures = 0;
          onConnect?.();
          await readSse(response.body, (frame) => {
            if (stop) return;
            if (onFrame(frame) === false) {
              stop = true;
              abort.abort();
            }
          }, attempt.signal);
        } catch {
          if (!paused) failures++;
        } finally {
          off();
          signal.removeEventListener("abort", end);
        }
        if (stop || signal.aborted) return;
        // Out of use: no wait; the loop waits for the page, then connects at once.
        if (paused) continue;
        await sleep(this.retryMs[Math.min(failures, this.retryMs.length - 1)] ?? 1000, signal);
      }
    })();
    return () => abort.abort();
  }

  // ---------------------------------------------------------------- the reads

  async listSessions(filter: SessionFilter = {}): Promise<SessionSummary[]> {
    const query = new URLSearchParams();
    if (filter.backend) query.set("backend", filter.backend);
    if (filter.project) query.set("project", filter.project);
    if (filter.archived) query.set("archived", "1");
    for (const [key, value] of Object.entries(filter.labels ?? {})) query.append("label", `${key}=${value}`);
    const q = query.size ? `?${query}` : "";
    const { sessions } = await this.json<{ sessions: WireSession[] }>("GET", `/v1/sessions${q}`);
    return sessions.map((s) => toSummary(s)).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  subscribeList(onChange: () => void, filter: SessionFilter = {}): () => void {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(filter.labels ?? {})) query.append("label", `${key}=${value}`);
    const path = query.size ? `/v1/stream?${query}` : "/v1/stream";
    let connected = false;
    return this.stream(path, () => undefined, (frame) => {
      if (frame.event === "session.changed") onChange();
    }, () => {
      if (connected) onChange();
      connected = true;
    });
  }

  async getSession(id: string): Promise<SessionSnapshot | undefined> {
    const response = await this.request("GET", `/v1/sessions/${encodeURIComponent(id)}`);
    if (response.status === 404) return undefined;
    if (!response.ok) throw await errorOf(response);
    const converter = new SessionConverter();
    const snap = converter.snapshot((await response.json()) as WireSnapshot);
    this.converters.set(id, converter);
    return snap;
  }

  async listRequests(id: string, status?: "open"): Promise<OpenRequest[]> {
    const query = status ? `?status=${status}` : "";
    const { requests } = await this.json<{ requests: OpenRequest[] }>("GET", `/v1/sessions/${encodeURIComponent(id)}/requests${query}`);
    return requests;
  }

  subscribe(id: string, after: number, onEvent: (e: StreamEvent) => void): () => void {
    let converter = this.converters.get(id);
    if (!converter) this.converters.set(id, (converter = new SessionConverter()));
    // The cursor of the page wins: the store of the page has the events up to `after`.
    converter.lastSeq = after;
    const conv = converter;
    return this.stream(`/v1/sessions/${encodeURIComponent(id)}/stream`, () => conv.lastSeq, (frame) => {
      const event = conv.frame(frame);
      if (event) onEvent(event);
      // After `resync` the control plane closes the stream. The page gets a new snapshot and subscribes again.
      if (event?.type === "resync") return false;
    });
  }

  async searchTranscripts(query: string): Promise<SearchHit[]> {
    const q = query.trim();
    if (q.length < 2) return [];
    const { hits } = await this.json<{ hits: WireSearchHit[] }>("GET", `/v1/search?q=${encodeURIComponent(q)}`);
    return hits.map(toSearchHit);
  }

  async listBackends(): Promise<Backend[]> {
    const answer = await this.json<{ sandboxes: { backend: string }[]; cloud: { backend: string; location?: string } | null }>("GET", "/v1/sandboxes");
    const names = new Set(answer.sandboxes.map((s) => s.backend));
    if (answer.cloud) names.add(answer.cloud.backend);
    // Each computer of the local agent is a Docker backend that is online while the control plane reaches it.
    const { computers } = await this.listComputers().catch(() => ({ computers: [] as Computer[] }));
    const local = computers.map((c): Backend => ({
      id: `computer:${c.id}`, kind: "docker", label: `${c.name} (local agent)`, state: c.online ? "online" : "offline",
      ...(c.online ? {} : { detail: c.lastSeenAt ? `Last seen ${new Date(c.lastSeenAt).toLocaleString()}` : c.detail ?? "Not reached" }),
    }));
    return [...[...names].sort().map(toBackend), ...local];
  }

  async listSandboxes(): Promise<SandboxChoice[]> {
    const { sandboxes } = await this.getSandboxes();
    return sandboxes.map(({ id, name, backend, state, reachable, chatSessionId }) => ({ id, name, backend, state, reachable, chatSessionId }));
  }

  async getSandboxes(): Promise<SandboxOverview> {
    const [answer, sessions] = await Promise.all([
      this.json<{ sandboxes: WireSandbox[]; terminals: boolean; cloud: SandboxOverview["cloud"] }>("GET", "/v1/sandboxes"),
      // Session metadata is optional for the sandbox list; a handoff replica can report unavailable until it opens its stores.
      // With the archived sessions: an archived sandbox shows "Archived" and a restore.
      this.json<{ sessions: WireSession[] }>("GET", "/v1/sessions?archived=1").catch((error: unknown) => {
        if (error instanceof ApiError && (error.status === 404 || (error.status === 503 && error.code === "unavailable"))) return { sessions: [] as WireSession[] };
        throw error;
      }),
    ]);
    const chat = new Map(sessions.sessions.filter((s) => s.mode === "chat" && s.currentSandboxId && !s.archivedAt).map((s) => [s.currentSandboxId!, s.id]));
    // The archive of a session archives its sandbox and all its sessions; a restore of one restores the sandbox.
    const live = new Map<string, string>();
    const archived = new Map<string, string>();
    for (const s of sessions.sessions) {
      if (!s.currentSandboxId) continue;
      const map = s.archivedAt ? archived : live;
      if (!map.has(s.currentSandboxId) || s.mode === "chat") map.set(s.currentSandboxId, s.id);
    }
    const archiveOf = (sandboxId: string): SandboxInfo["archive"] => {
      const active = live.get(sandboxId);
      if (active) return { sessionId: active, archived: false };
      const ended = archived.get(sandboxId);
      return ended ? { sessionId: ended, archived: true } : undefined;
    };
    const reposOf = new Map<string, string[]>();
    for (const s of sessions.sessions) {
      if (!s.currentSandboxId || !s.repos?.length) continue;
      reposOf.set(s.currentSandboxId, [...new Set([...(reposOf.get(s.currentSandboxId) ?? []), ...s.repos])]);
    }
    const cloud = answer.cloud;
    return {
      terminals: answer.terminals,
      cloud,
      sandboxes: answer.sandboxes.map((s) => ({
        id: s.sandboxId,
        name: s.name,
        backend: toBackend(s.backend),
        state: s.state,
        reachable: s.endpoint !== null,
        chatSessionId: chat.get(s.sandboxId) ?? null,
        location: s.location ?? "",
        // The same rule as the old page: the control plane manages only its own cloud sandboxes.
        owned: cloud !== null && s.cloud !== null && s.cloud !== undefined && s.backend === cloud.backend,
        hasAgent: Array.isArray(s.command) && s.command.length > 0,
        updatedAt: Date.parse(s.updatedAt) || 0,
        createdAt: Date.parse(s.createdAt ?? s.updatedAt) || 0,
        labels: s.labels ?? {},
        repos: reposOf.get(s.sandboxId) ?? [],
        harness: s.cloud?.harness ?? null,
        ...(archiveOf(s.sandboxId) ? { archive: archiveOf(s.sandboxId) } : {}),
      })),
    };
  }

  async listProjects(): Promise<{ id: string; name: string; kind: "personal" | "shared" }[]> {
    // The control plane has no project list yet. Each person has a personal project. [preview]
    const sessions = await this.listSessions();
    const ids = [...new Set(sessions.map((s) => s.project.id))];
    return ids.map((id) => ({ id, name: "Personal", kind: "personal" }));
  }

  async listRepositories(): Promise<RepositoryList> {
    const answer = await this.json<{ host: string | null; login: "ok" | "missing"; repositories: { fullName: string; outsideList?: boolean }[] }>("GET", "/v1/repositories");
    const outsideList = answer.repositories.filter((r) => r.outsideList === true).map((r) => r.fullName);
    return { repositories: answer.repositories.map((r) => r.fullName), login: answer.host === null ? "none" : answer.login, ...(outsideList.length ? { outsideList } : {}) };
  }

  async checkRepository(repo: string): Promise<RepositoryCheck> {
    const answer = await this.json<RepositoryCheck>("GET", `/v1/repositories/check?repo=${encodeURIComponent(repo)}`);
    return {
      repo: answer.repo, host: answer.host, login: answer.login, reachable: answer.reachable, defaultBranch: answer.defaultBranch,
      ...(answer.list ? { list: answer.list } : {}),
    };
  }

  async listEnvironments(): Promise<{ id: string; label: string; detail: string }[]> {
    return []; // No environment list in the control plane yet. [preview]
  }

  async listHarnesses(): Promise<{ id: string; label: string }[]> {
    return this.options.harnesses ?? [{ id: "omp", label: "omp" }];
  }

  async getAccount(): Promise<Account> {
    const me = await this.json<{ user: { id: string; tenant: string; login?: string; name?: string }; admin?: boolean }>("GET", "/v1/me");
    const logins = await this.json<{ logins: { provider: string; kind: string; status: string }[] }>("GET", "/v1/logins").catch(() => ({ logins: [] }));
    const harnesses = await this.listHarnesses();
    const signedIn = logins.logins.some((l) => l.kind === "model" && l.status === "ok");
    return {
      name: me.user.name ?? me.user.login ?? me.user.id,
      email: me.user.login ?? "",
      tenant: me.user.tenant,
      agentIdentity: "",
      // A harness gets its model through the gateway of the control plane, thus one usable login is enough. [preview]
      harnesses: harnesses.map((h) => ({ ...h, signedIn })),
      admin: me.admin === true,
    };
  }

  async signOut(): Promise<void> {
    await this.options.onSignOut?.();
  }

  // ---------------------------------------------------------------- the commands

  async createSession(input: NewSessionInput): Promise<{ id: string; bridge?: BridgeStart }> {
    const { session, bridge } = await this.command<{ session: WireSession; bridge?: BridgeStart }>("POST", "/v1/sessions", {
      harness: input.harness,
      backend: input.backendId,
      ...(input.sandboxId ? { sandboxId: input.sandboxId, startBridge: true } : {}),
      ...(input.newSandbox
        ? { sandbox: { new: { ...(input.sandboxName ? { name: input.sandboxName } : {}), ...(input.computerId ? { computer: input.computerId } : {}) } } }
        : {}),
      repos: input.repositoryBindings?.map(({ repo, baseBranch, ref }) => ({ repo, ...(ref ? { ref } : baseBranch ? { baseBranch } : {}) })) ?? input.repos.map((repo) => ({ repo })),
      ...(input.prompt.trim() ? { prompt: input.prompt } : {}),
      ...(input.environment ? { environment: input.environment } : {}),
      ...(input.projectId ? { project: input.projectId } : {}),
      ...(input.model ? { model: input.model } : {}),
      approvalMode: input.approvalMode ?? "auto",
      ...(input.labels ? { labels: input.labels } : {}),
    });
    return { id: session.id, ...(bridge ? { bridge } : {}) };
  }

  async createSandbox(input: { name: string; harness?: string }): Promise<void> {
    await this.json("POST", "/v1/sandboxes", { name: input.name, ...(input.harness ? { harness: input.harness } : {}), prepare: true });
  }

  async startFresh(sandbox: SandboxInfo): Promise<{ sessionId: string }> {
    // The control plane copies the name, the repositories, the size, the egress and the labels of the old sandbox.
    const { session } = await this.command<{ session: WireSession }>("POST", "/v1/sessions", {
      harness: sandbox.harness ?? "omp",
      backend: sandbox.backend.id,
      sandbox: { new: { from: sandbox.id } },
      approvalMode: "auto",
    });
    return { sessionId: session.id };
  }

  async getSandboxActivity(id: string, after = 0): Promise<ActivityPage> {
    try {
      return await this.json<ActivityPage>("GET", `/v1/sandboxes/${encodeURIComponent(id)}/activity?after=${after}`);
    } catch (error) {
      // A control plane before the timeline (0.11) has no such path: no rows.
      if (error instanceof ApiError && error.status === 404) return { events: [], next: after };
      throw error;
    }
  }

  async startSandbox(id: string): Promise<void> {
    await this.json("POST", `/v1/sandboxes/${encodeURIComponent(id)}/start`, { prepare: true });
  }

  async stopSandbox(id: string): Promise<void> {
    await this.json("POST", `/v1/sandboxes/${encodeURIComponent(id)}/stop`, {});
  }

  async deleteSandbox(id: string): Promise<void> {
    await this.json("DELETE", `/v1/sandboxes/${encodeURIComponent(id)}`);
  }

  /**
   * The terminal protocol of the control plane (src/control/terminal.ts):
   * 1. `POST /v1/sandboxes/{id}/terminal` gives a ticket (a WebSocket has no Authorization header);
   * 2. the WebSocket opens with the ticket and sends "start", then "resize" messages (text JSON);
   * 3. the input and the output are binary messages; "exit" and "error" are text JSON.
   */
  openTerminal(sandboxId: string, command: TerminalCommand, size: { cols: number; rows: number }, handlers: TerminalHandlers): TerminalConnection {
    let socket: WebSocket | null = null;
    let closed = false;
    let ended = false;
    const encoder = new TextEncoder();
    const end = () => {
      if (ended) return;
      ended = true;
      handlers.onClose();
    };
    void (async () => {
      let ticket: string;
      try {
        ({ ticket } = await this.json<{ ticket: string }>("POST", `/v1/sandboxes/${encodeURIComponent(sandboxId)}/terminal`));
      } catch (error) {
        if (!closed) handlers.onError(error instanceof Error ? error.message : String(error));
        return end();
      }
      if (closed) return end();
      const ws = (this.options.webSocket ?? ((url: string) => new WebSocket(url)))(
        `${this.wsBase()}/v1/sandboxes/${encodeURIComponent(sandboxId)}/terminal?ticket=${encodeURIComponent(ticket)}`,
      );
      socket = ws;
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "start", command, cols: size.cols, rows: size.rows }));
        handlers.onOpen?.();
      };
      ws.onmessage = (message) => {
        if (typeof message.data !== "string") return handlers.onData(new Uint8Array(message.data as ArrayBuffer));
        try {
          const value = JSON.parse(message.data) as { type?: string; code?: number; message?: string };
          if (value.type === "exit") handlers.onExit(value.code ?? 0);
          else if (value.type === "error") handlers.onError(value.message ?? "the terminal failed");
        } catch {
          // Not JSON: ignore it.
        }
      };
      ws.onclose = end;
    })();
    return {
      send: (data) => {
        if (socket?.readyState === 1) socket.send(encoder.encode(data));
      },
      resize: (cols, rows) => {
        size = { cols, rows };
        if (socket?.readyState === 1) socket.send(JSON.stringify({ type: "resize", cols, rows }));
      },
      close: () => {
        closed = true;
        socket?.close();
      },
    };
  }

  /** The WebSocket origin of the control plane. */
  private wsBase(): string {
    return this.origin().replace(/^http/, "ws");
  }

  /** The HTTP origin of the control plane. */
  private origin(): string {
    if (this.base) return this.base;
    // The same origin: the page of the browser. (No DOM types here: the tests of the repository root import this file.)
    const page = (globalThis as { location?: { origin: string } }).location;
    if (!page) throw new Error("no origin: set baseUrl");
    return page.origin;
  }

  // ---------------------------------------------------------------- the logins, the users, the release

  async listLogins(): Promise<ProviderLogin[]> {
    return (await this.json<{ logins: ProviderLogin[] }>("GET", "/v1/logins")).logins;
  }

  async startLogin(provider: string): Promise<StartedLogin> {
    return this.json("POST", `/v1/logins/${encodeURIComponent(provider)}/start`);
  }

  async pollLogin(provider: string, ticket: string): Promise<"ok" | "pending"> {
    const { status } = await this.json<{ status: string }>("POST", `/v1/logins/${encodeURIComponent(provider)}/poll`, { ticket });
    return status === "ok" ? "ok" : "pending";
  }
  async listServices(): Promise<ServiceList> {
    return this.json<ServiceList>("GET", "/v1/services");
  }

  async grantService(appId: string): Promise<ServiceGrant> {
    const { grant } = await this.json<{ grant: ServiceGrant }>("PUT", `/v1/services/${encodeURIComponent(appId)}/grant`);
    return grant;
  }

  async revokeService(appId: string): Promise<void> {
    await this.json("DELETE", `/v1/services/${encodeURIComponent(appId)}/grant`);
  }

  async listComputers(): Promise<{ available: boolean; computers: Computer[] }> {
    try {
      return await this.json<{ available: boolean; computers: Computer[] }>("GET", "/v1/computers");
    } catch (error) {
      // A control plane before the local agent has no such path.
      if (error instanceof ApiError && error.status === 404) return { available: false, computers: [] };
      throw error;
    }
  }

  async revokeComputer(id: string): Promise<void> {
    await this.json("DELETE", `/v1/computers/${encodeURIComponent(id)}`);
  }

  async getNotifySettings(): Promise<TeamsNotifySettings> {
    return this.json<TeamsNotifySettings>("GET", "/v1/notify");
  }

  async putTeamsNotify(input: { url?: string; events?: NotifyEvent[]; text?: boolean }): Promise<TeamsNotifySettings> {
    return this.json<TeamsNotifySettings>("PUT", "/v1/notify/teams", input);
  }

  async testTeamsNotify(): Promise<{ status: number }> {
    return this.json("POST", "/v1/notify/teams/test", {});
  }

  async deleteTeamsNotify(): Promise<TeamsNotifySettings> {
    return this.json<TeamsNotifySettings>("DELETE", "/v1/notify/teams");
  }


  async listUsers(): Promise<AdminUser[]> {
    return (await this.json<{ users: AdminUser[] }>("GET", "/v1/admin/users")).users;
  }

  async putUser(objectId: string, input: { email: string; enabled: boolean }): Promise<AdminUser> {
    return (await this.json<{ user: AdminUser }>("PUT", `/v1/admin/users/${encodeURIComponent(objectId)}`, input)).user;
  }

  async getRelease(): Promise<ReleaseInfo | null> {
    try {
      const manifest = await this.json<{ version: string; targets: Record<string, unknown> }>("GET", "/v1/release");
      return { version: manifest.version, targets: Object.keys(manifest.targets ?? {}) };
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  async getDownload(target: string): Promise<ReleaseDownload> {
    const { ticket, sha256 } = await this.json<{ ticket: string; sha256: string }>("POST", `/v1/release/${encodeURIComponent(target)}/ticket`);
    const control = this.origin();
    return { address: `${control}/v1/release/${encodeURIComponent(target)}?ticket=${encodeURIComponent(ticket)}`, control, sha256 };
  }

  async startBridge(id: string): Promise<BridgeStart> {
    const { bridge } = await this.json<{ bridge: BridgeStart }>("POST", `/v1/sessions/${encodeURIComponent(id)}/bridge`);
    return bridge;
  }

  async sendPrompt(id: string, text: string, intent: "queue" | "steer"): Promise<void> {
    await this.command("POST", `/v1/sessions/${encodeURIComponent(id)}/prompts`, { content: text, intent });
  }
  async queuePrompt(id: string, text: string, intent: "queue" | "steer" = "queue"): Promise<PromptReceipt> {
    const { prompt } = await this.command<{ prompt: PromptReceipt }>("POST", `/v1/sessions/${encodeURIComponent(id)}/prompts`, { content: text, intent });
    return prompt;
  }

  async waitPrompt(id: string, promptId: string, timeoutSeconds: number, untilInput = false): Promise<PromptWaitAnswer> {
    // The control plane caps a wait at 25 s (SESSION_PROMPT_WAIT_MAX_SECONDS in src/contract/session.ts).
    const timeout = Math.min(Math.max(Math.trunc(timeoutSeconds), 0), 25);
    const until = untilInput ? "&until=input" : "";
    return this.json<PromptWaitAnswer>("GET", `/v1/sessions/${encodeURIComponent(id)}/prompts/${encodeURIComponent(promptId)}/wait?timeout=${timeout}${until}`);
  }

  async listModels(harness: string): Promise<ModelChoices> {
    const list = await this.json<ModelChoices>("GET", `/v1/models?harness=${encodeURIComponent(harness)}`);
    return { models: list.models ?? [], default: list.default ?? null, ...(list.error ? { error: list.error } : {}) };
  }

  async configure(id: string, settings: { model: string }): Promise<void> {
    await this.command("POST", `/v1/sessions/${encodeURIComponent(id)}/configure`, { model: settings.model });
  }
  async setApprovalMode(id: string, approvalMode: ApprovalMode): Promise<void> {
    await this.command("POST", `/v1/sessions/${encodeURIComponent(id)}/approval-mode`, { approvalMode });
  }

  async retryPrompt(id: string, promptId: string, model?: string): Promise<void> {
    await this.command("POST", `/v1/sessions/${encodeURIComponent(id)}/prompts/${encodeURIComponent(promptId)}/retry`, model ? { model } : {});
  }

  async cancelPrompt(id: string, promptId: string): Promise<void> {
    await this.json("DELETE", `/v1/sessions/${encodeURIComponent(id)}/prompts/${encodeURIComponent(promptId)}`);
  }

  async answerRequest(id: string, requestId: string, decision: RequestDecision): Promise<void> {
    await this.command("POST", `/v1/sessions/${encodeURIComponent(id)}/requests/${encodeURIComponent(requestId)}`, { resolution: decision });
  }

  async interrupt(id: string): Promise<void> {
    await this.command("POST", `/v1/sessions/${encodeURIComponent(id)}/interrupt`, {});
  }

  async archiveSession(id: string, archived: boolean): Promise<void> {
    await this.json("PATCH", `/v1/sessions/${encodeURIComponent(id)}`, { archived });
  }

  async markRead(id: string): Promise<void> {
    // The control plane limits the value to the last event of the session.
    const seq = this.converters.get(id)?.lastSeq ?? Number.MAX_SAFE_INTEGER;
    await this.json("POST", `/v1/sessions/${encodeURIComponent(id)}/read`, { seq });
  }

  async pause(_id: string): Promise<void> {
    throw new ApiError(501, "unsupported", "the control plane has no pause yet");
  }

  async resume(_id: string): Promise<void> {
    throw new ApiError(501, "unsupported", "the control plane has no resume yet");
  }

  async move(_id: string, _backendId: string): Promise<void> {
    throw new ApiError(501, "unsupported", "the control plane has no move yet");
  }
}

async function errorOf(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => "");
  try {
    const body = JSON.parse(text) as { error?: string | { code?: string; message?: string }; message?: string; code?: string };
    const error = typeof body.error === "object" ? body.error : { code: body.code ?? body.error, message: body.message };
    return new ApiError(response.status, error?.code ?? "error", error?.message ?? (text || response.statusText));
  } catch {
    return new ApiError(response.status, "error", text || response.statusText);
  }
}
