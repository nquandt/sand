// The mock API. The UI uses only the `SandApi` interface. A later phase replaces `MockApi` with the
// real `client-runtime` (REST commands with clientRequestId, and the SSE stream of section 9).
import type {
  AdminUser, AgentRequest, ApprovalMode, Backend, BridgeStart, Computer, Item, StartedLogin, ModelChoices, PromptFailure, ProviderLogin, ReleaseDownload, ReleaseInfo, SandboxChoice, SandboxInfo, SandboxOverview, NewSessionInput, QueuedPrompt, RequestDecision, SearchHit,
  SessionSnapshot, SessionSummary, StreamEvent, TerminalCommand, TerminalConnection, TerminalHandlers, Usage,
} from "@sand/client-core/types.ts";
import { ApiError, type ServiceGrant, type ServiceList, type NotifyEvent, type TeamsNotifySettings } from "@sand/client-core/api.ts";
import type { ActivityEvent, ActivityPage } from "@sand/client-core/activity.ts";
import { ACCOUNT, BACKENDS, buildSessions, ENVIRONMENTS, HARNESSES, PROJECTS, REPOSITORIES, type MockSession } from "./data.ts";
import { LIVE_ANSWER, LIVE_REASONING, LIVE_TEST_OUTPUT, TEST_OUTPUT } from "./content.ts";
import { previewText } from "@sand/ui-session/lib/utils.ts";

export type { SandApi, SessionFilter } from "@sand/client-core/api.ts";
import type { SandApi, SessionFilter } from "@sand/client-core/api.ts";

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("aborted", "AbortError")); }, { once: true });
});
const delay = <T,>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));

interface Runtime {
  rec: MockSession;
  seq: number;
  listeners: Set<(e: StreamEvent) => void>;
  queue: QueuedPrompt[];
  turn?: AbortController;
  /** A running item that an interrupt must close. */
  openItems: Set<string>;
  draft?: { id: string; kind: "assistant_message" | "reasoning"; text: string };
  liveStarted?: boolean;
  /** The sandbox of a session from the New session page. */
  sandboxId?: string;
  /** The last prompt, if it failed. */
  failure?: PromptFailure;
}

/** The models of the mock account, grouped by provider as `GET /v1/models` sends them. */
const MODELS: ModelChoices = {
  default: "github-copilot/claude-sonnet-5.5",
  models: [
    { id: "github-copilot/claude-sonnet-5.5", provider: "github-copilot", label: "Claude Sonnet 5.5" },
    { id: "github-copilot/claude-opus-5.5", provider: "github-copilot", label: "Claude Opus 5.5" },
    { id: "github-copilot/gpt-5", provider: "github-copilot", label: "GPT-5 (the policy of the organization blocks it)" },
    { id: "github-copilot/o1-preview", provider: "github-copilot", label: "o1 preview (the agent refuses it)" },
    { id: "anthropic/claude-haiku-5-5", provider: "anthropic", label: "Claude Haiku 5.5" },
  ],
};
/** A prompt with the word "fail" fails with this model in the mock. A retry with a different model works. */
const BLOCKED_MODEL = "github-copilot/gpt-5";
/** The mock agent refuses this model for a configure command. */
const REFUSED_MODEL = "github-copilot/o1-preview";

export class MockApi implements SandApi {
  private rt = new Map<string, Runtime>();
  private listListeners = new Set<() => void>();
  private n = 0;
  private notifyState: TeamsNotifySettings = {
    configured: false, url: "not set", host: null,
    events: ["needs_input", "permission", "escalated", "turn_failed"], text: false,
    defaultChannel: false, lastError: null,
  };
  private serviceList: ServiceList = {
    services: [{
      appId: "11111111-2222-4333-8444-555555555555",
      name: "planner",
      modes: ["app", "delegated"],
      grant: null,
    }],
    unlisted: [],
  };

  constructor() {
    for (const rec of buildSessions()) {
      // The mock sessions that did not end run in "dev" (Docker) or "api" (Azure): a terminal can open on them.
      if (rec.summary.status !== "archived") rec.summary.sandboxId = rec.summary.backend.kind === "azure" ? "sbx_api" : "sbx_dev";
      this.rt.set(rec.summary.id, { rec, seq: rec.items.length + rec.requests.length, listeners: new Set(), queue: [], openItems: new Set() });
    }
  }


  // ---- reads

  async listSessions(filter: SessionFilter = {}) {
    const out = [...this.rt.values()].map((r) => r.rec.summary)
      .filter((s) => (!filter.backend || s.backend.id === filter.backend) && (!filter.project || s.project.id === filter.project))
      .filter((s) => filter.archived || s.status !== "archived");
    return delay(out.sort((a, b) => b.updatedAt - a.updatedAt), 60);
  }
  subscribeList(onChange: () => void) { this.listListeners.add(onChange); return () => void this.listListeners.delete(onChange); }

  async getSession(id: string): Promise<SessionSnapshot | undefined> {
    const r = this.rt.get(id);
    if (!r) return delay(undefined);
    return delay({ session: r.rec.summary, items: r.rec.items.slice(), requests: r.rec.requests.slice(), queue: r.queue.slice(), usage: r.rec.usage, failure: r.failure ?? null, lastSeq: r.seq }, 150);
  }

  subscribe(id: string, after: number, onEvent: (e: StreamEvent) => void) {
    const r = this.rt.get(id);
    if (!r) return () => {};
    r.listeners.add(onEvent);
    if (r.seq > after) { /* The mock keeps no log: a new snapshot is the resync. */ }
    if (r.draft) onEvent({ type: "draft", itemId: r.draft.id, kind: r.draft.kind, text: r.draft.text });
    if (r.rec.live === "turn" && !r.liveStarted) {
      r.liveStarted = true;
      void this.runTurn(r, () => this.liveScript(r));
    }
    return () => void r.listeners.delete(onEvent);
  }

  async searchTranscripts(query: string): Promise<SearchHit[]> {
    const q = query.trim().toLowerCase();
    if (q.length < 2) return [];
    const hits: SearchHit[] = [];
    for (const { rec } of this.rt.values()) {
      for (const it of rec.items) {
        const text = itemText(it);
        const i = text.toLowerCase().indexOf(q);
        if (i < 0) continue;
        const a = Math.max(0, i - 50), b = Math.min(text.length, i + q.length + 70);
        const snippet = (a > 0 ? "…" : "") + text.slice(a, i) + "[[" + text.slice(i, i + q.length) + "]]" + text.slice(i + q.length, b) + (b < text.length ? "…" : "");
        hits.push({ sessionId: rec.summary.id, sessionTitle: rec.summary.title, itemId: it.id, itemKind: it.kind, snippet: snippet.replace(/\s+/g, " "), at: rec.summary.updatedAt, ended: rec.summary.status === "archived" });
        if (hits.filter((h) => h.sessionId === rec.summary.id).length >= 3) break;
      }
    }
    return delay(hits.slice(0, 40), 200);
  }

  async listServices(): Promise<ServiceList> {
    const list = {
      services: this.serviceList.services.map((service) => ({
        ...service,
        modes: [...service.modes],
        grant: service.grant ? { ...service.grant } : null,
      })),
      unlisted: this.serviceList.unlisted.map((entry) => ({ ...entry, grant: { ...entry.grant } })),
    };
    return delay(list, 60);
  }

  async grantService(appId: string): Promise<ServiceGrant> {
    const service = this.serviceList.services.find((entry) => entry.appId.toLowerCase() === appId.toLowerCase());
    if (!service) throw new ApiError(404, "not_found", "no such service");
    if (!service.modes.includes("app")) throw new ApiError(409, "conflict", `the service "${service.name}" does not call with an app-only token; it needs no grant`);
    const createdAt = new Date().toISOString();
    service.grant = {
      appId: service.appId,
      createdAt,
      expiresAt: new Date(Date.parse(createdAt) + 90 * 86_400_000).toISOString(),
      revokedAt: null,
    };
    return delay({ ...service.grant }, 60);
  }

  async revokeService(appId: string): Promise<void> {
    const service = this.serviceList.services.find((entry) => entry.appId.toLowerCase() === appId.toLowerCase());
    const unlisted = this.serviceList.unlisted.find((entry) => entry.appId.toLowerCase() === appId.toLowerCase());
    const grant = service?.grant ?? unlisted?.grant;
    if (!service && !unlisted) throw new ApiError(404, "not_found", "no such service grant");
    if (grant) grant.revokedAt = new Date().toISOString();
    await delay(undefined, 60);
  }

  listBackends() { return delay(BACKENDS); }

  /** The computers of the local agent of the mock: one online, one offline. */
  private computers: Computer[] = [
    { id: "cmp_00000000000000000001", name: "nq-desktop", platform: "windows", version: "0.34.0", online: true, checkedAt: new Date().toISOString(), lastSeenAt: new Date(Date.now() - 30_000).toISOString(), createdAt: new Date(Date.now() - 7 * 86_400_000).toISOString() },
    { id: "cmp_00000000000000000002", name: "nq-laptop", platform: "darwin", version: "0.34.0", online: false, checkedAt: new Date().toISOString(), lastSeenAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), createdAt: new Date(Date.now() - 30 * 86_400_000).toISOString(), detail: "the computer did not answer in 5 s" },
  ];
  listComputers() { return delay({ available: true, computers: this.computers.map((c) => ({ ...c })) }); }
  async revokeComputer(id: string): Promise<void> {
    if (!this.computers.some((c) => c.id === id)) throw new ApiError(404, "not_found", "no such computer");
    this.computers = this.computers.filter((c) => c.id !== id);
    await delay(undefined, 60);
  }
  listSandboxes(): Promise<SandboxChoice[]> {
    return this.getSandboxes().then((o) => o.sandboxes.map(({ id, name, backend, state, reachable, chatSessionId }) => ({ id, name, backend, state, reachable, chatSessionId })));
  }

  /** The sandboxes of the mock. "azure" sandboxes are the cloud sandboxes of the mock control plane. */
  private sandboxes: SandboxInfo[] = [
    { id: "sbx_dev", name: "dev", backend: BACKENDS[0]!, location: "nq-desktop", state: "running", reachable: true, chatSessionId: null, owned: false, hasAgent: true, updatedAt: Date.now() - 3_600_000, createdAt: Date.now() - 2 * 86_400_000, labels: { team: "core" }, repos: ["nquandt/sand"], harness: null },
    { id: "sbx_api", name: "api", backend: BACKENDS[2]!, location: "westeurope", state: "running", reachable: true, chatSessionId: null, owned: true, hasAgent: true, updatedAt: Date.now() - 600_000, createdAt: Date.now() - 86_400_000, labels: { team: "core", env: "dev" }, repos: ["nquandt/api"], harness: "omp" },
    { id: "sbx_api2b7c", name: "api", backend: BACKENDS[2]!, location: "westeurope", state: "stopped", reachable: false, chatSessionId: null, owned: true, hasAgent: true, updatedAt: Date.now() - 3 * 86_400_000, createdAt: Date.now() - 4 * 86_400_000, labels: {}, repos: ["nquandt/api"], harness: "omp" },
    { id: "sbx_old", name: "old", backend: BACKENDS[0]!, location: "nq-desktop", state: "stopped", reachable: false, chatSessionId: null, owned: false, hasAgent: false, updatedAt: Date.now() - 5 * 86_400_000, createdAt: Date.now() - 9 * 86_400_000, labels: {}, repos: [], harness: null },
  ];

  getSandboxes(): Promise<SandboxOverview> {
    const used = new Map([...this.rt.values()].filter((r) => r.sandboxId).map((r) => [r.sandboxId!, r.rec.summary.id]));
    // The sessions of the mock data run in "dev" (a Docker sandbox): a chat session opens from it.
    const first = [...this.rt.values()].find((r) => r.rec.summary.mode === "chat" && r.rec.summary.status !== "archived");
    const sandboxes = this.sandboxes.map((s) => {
      const chatSessionId = used.get(s.id) ?? (s.id === "sbx_dev" ? first?.rec.summary.id ?? null : null);
      // Like the control plane: the sandbox is archived when all its sessions are.
      const mine = [...this.rt.values()].map((r) => r.rec.summary).filter((x) => x.sandboxId === s.id);
      const live = mine.find((x) => x.status !== "archived");
      const archive = live ? { sessionId: live.id, archived: false } : mine[0] ? { sessionId: mine[0].id, archived: true } : undefined;
      return { ...s, chatSessionId, ...(archive ? { archive } : {}) };
    });
    return delay({ sandboxes, terminals: true, cloud: { backend: BACKENDS[2]!.id, image: "sandmock.azurecr.io/sand-base:0.7.0", location: "westeurope" } });
  }

  async createSandbox(input: { name: string; harness?: string }) {
    await delay(null, 1200);
    // 0.20.0: a name is not unique; a second sandbox with a name is a new sandbox.
    this.sandboxes.push({ id: `sbx_${input.name}${++this.n}`, name: input.name, backend: BACKENDS[2]!, location: "westeurope", state: "running", reachable: true, chatSessionId: null, owned: true, hasAgent: !!input.harness, updatedAt: Date.now(), createdAt: Date.now(), labels: {}, repos: [], harness: input.harness ?? null });
  }

  async startFresh(sandbox: SandboxInfo) {
    const { id } = await this.createSession({ harness: sandbox.harness ?? "omp", backendId: sandbox.backend.id, newSandbox: true, sandboxName: sandbox.name, repos: sandbox.repos, environment: "", prompt: "" });
    // Like the control plane: the labels of the old sandbox come with it.
    const made = this.sandboxes.find((s) => s.chatSessionId === id);
    if (made) made.labels = { ...sandbox.labels };
    return { sessionId: id };
  }

  /** The first request for a sandbox starts its mock start: one step ends each 1.5 s, and the clone fails. */
  private activityStart = new Map<string, number>();

  getSandboxActivity(id: string, after = 0): Promise<ActivityPage> {
    const start = this.activityStart.get(id) ?? Date.now();
    this.activityStart.set(id, start);
    const events = mockActivity(id, start, Date.now()).filter((e) => e.seq > after);
    return delay({ events, next: events.at(-1)?.seq ?? after });
  }

  async startSandbox(id: string) { await delay(null, 800); this.setSandbox(id, { state: "running", reachable: true }); }
  async stopSandbox(id: string) { await delay(null, 500); this.setSandbox(id, { state: "stopped", reachable: false }); }
  async deleteSandbox(id: string) { await delay(null, 500); this.sandboxes = this.sandboxes.filter((s) => s.id !== id); }

  private setSandbox(id: string, change: Partial<SandboxInfo>) {
    this.sandboxes = this.sandboxes.map((s) => (s.id === id ? { ...s, ...change, updatedAt: Date.now() } : s));
  }

  /** A local echo: a line runs nothing, "exit" stops the program with code 0. */
  openTerminal(sandboxId: string, command: TerminalCommand, _size: { cols: number; rows: number }, h: TerminalHandlers): TerminalConnection {
    const enc = new TextEncoder();
    const out = (s: string) => h.onData(enc.encode(s));
    const name = this.sandboxes.find((s) => s.id === sandboxId)?.name ?? sandboxId;
    const prompt = command === "agent" ? "\x1b[36m›\x1b[0m " : `\x1b[32msand@${name}\x1b[0m:\x1b[34m/workspace\x1b[0m$ `;
    let line = "";
    let open = true;
    const timer = setTimeout(() => {
      h.onOpen?.();
      out(`\x1b[2m# mock ${command === "agent" ? "agent" : "shell"} on ${name}: no backend. The keys echo locally. Type "exit" to stop.\x1b[0m\r\n${prompt}`);
    }, 150);
    const stop = (exit?: number) => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      if (exit !== undefined) h.onExit(exit);
      h.onClose();
    };
    return {
      send: (d) => {
        if (!open) return;
        for (const ch of d.replace(/\x1b\[20[01]~/g, "")) {
          if (ch === "\r") {
            const cmd = line.trim();
            line = "";
            out("\r\n");
            if (cmd === "exit") return stop(0);
            if (cmd) out(`\x1b[2mmock: "${cmd}" did not run\x1b[0m\r\n`);
            out(prompt);
          } else if (ch === "\x7f") {
            if (line) { line = line.slice(0, -1); out("\b \b"); }
          } else if (ch === "\x03") {
            line = "";
            out("^C\r\n" + prompt);
          } else if (ch >= " ") {
            line += ch;
            out(ch);
          }
        }
      },
      resize: () => {},
      close: () => stop(),
    };
  }
  startBridge(_id: string): Promise<BridgeStart> { return delay({ state: "running" as const }, 400); }
  listProjects() { return delay(PROJECTS); }
  listRepositories() { return delay({ repositories: REPOSITORIES, login: "ok" as const }); }
  checkRepository(repo: string) {
    // The mock: a typed key with "private" in it is not reachable; a host that is not GitHub or Azure DevOps has no Git host.
    const key = repo.replace(/^https?:\/\/(?:[^@/]+@)?/, "").replace(/\.git$/, "").replace(/^github\.com\//, "");
    const host = key.split("/").length === 2 ? "github.com" : key.startsWith("dev.azure.com/") ? "dev.azure.com" : null;
    return delay({ repo: key, host, login: host ? "ok" as const : "missing" as const, reachable: host !== null && !key.includes("private"), defaultBranch: host ? "main" : null }, 300);
  }
  listEnvironments() { return delay(ENVIRONMENTS); }
  listHarnesses() { return delay(HARNESSES.filter((h) => h.id !== "claude").map(({ id, label }) => ({ id, label }))); }
  getAccount() { return delay(ACCOUNT); }
  async signOut() { await delay(null, 300); }

  getNotifySettings(): Promise<TeamsNotifySettings> {
    return delay({ ...this.notifyState, events: [...this.notifyState.events] });
  }
  async putTeamsNotify(input: { url?: string; events?: NotifyEvent[]; text?: boolean }): Promise<TeamsNotifySettings> {
    if (!input.url && !this.notifyState.configured) throw new ApiError(400, "invalid_notify_config", '"url" must be a string');
    let host = this.notifyState.host;
    if (input.url) {
      try { host = new URL(input.url).hostname; } catch { host = null; }
    }
    this.notifyState = {
      ...this.notifyState,
      configured: true,
      url: "set",
      host,
      events: input.events === undefined ? [...this.notifyState.events] : [...input.events],
      text: input.text === undefined ? this.notifyState.text : input.text,
      lastError: null,
    };
    return this.getNotifySettings();
  }
  async testTeamsNotify(): Promise<{ status: number }> {
    if (!this.notifyState.configured) throw new ApiError(409, "notify_not_configured", "set a personal Teams webhook before testing it");
    return delay({ status: 202 });
  }
  async deleteTeamsNotify(): Promise<TeamsNotifySettings> {
    this.notifyState = {
      configured: false, url: "not set", host: null,
      events: ["needs_input", "permission", "escalated", "turn_failed"], text: false,
      defaultChannel: false, lastError: null,
    };
    return this.getNotifySettings();
  }

  // ---- the logins, the users, the release (mock: a login completes after two polls)

  private logins: ProviderLogin[] = [
    { provider: "anthropic", kind: "model", host: null, flow: "upload", status: "ok", updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), lastError: null },
    { provider: "copilot", kind: "model", host: null, flow: "service", status: "none", updatedAt: null, lastError: null },
    { provider: "github", kind: "git", host: "github.com", flow: "service", status: "expired", updatedAt: null, lastError: "the refresh token expired" },
    { provider: "openai", kind: "model", host: null, flow: "upload", status: "none", updatedAt: null, lastError: null },
  ];
  private polls = new Map<string, number>();
  private users: AdminUser[] = [
    { objectId: "0b1e7c2a-0000-4000-8000-000000000001", email: "owner@example.com", enabled: true, admin: true, source: "configured", updatedAt: null },
    { objectId: "0b1e7c2a-0000-4000-8000-000000000002", email: "dev@example.com", enabled: true, admin: false, source: "managed", updatedAt: new Date(Date.now() - 86_400_000).toISOString() },
    { objectId: "0b1e7c2a-0000-4000-8000-000000000003", email: "", enabled: false, admin: false, source: "managed", updatedAt: new Date(Date.now() - 7 * 86_400_000).toISOString() },
  ];

  listLogins() { return delay(this.logins.map((l) => ({ ...l }))); }
  async startLogin(provider: string): Promise<StartedLogin> {
    const ticket = `ticket-${provider}-${Date.now()}`;
    this.polls.set(ticket, 0);
    return delay({ prompt: { url: "https://github.com/login/device", code: "WDJB-MJHT", intervalSeconds: 2 }, ticket });
  }
  async pollLogin(provider: string, ticket: string): Promise<"ok" | "pending"> {
    const count = (this.polls.get(ticket) ?? 0) + 1;
    this.polls.set(ticket, count);
    if (count < 2) return delay("pending" as const);
    const login = this.logins.find((l) => l.provider === provider);
    if (login) Object.assign(login, { status: "ok", updatedAt: new Date().toISOString(), lastError: null });
    return delay("ok" as const);
  }
  listUsers() { return delay(this.users.map((u) => ({ ...u }))); }
  async putUser(objectId: string, input: { email: string; enabled: boolean }): Promise<AdminUser> {
    const id = objectId.toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new ApiError(400, "invalid", "object ID must be a UUID");
    const old = this.users.find((u) => u.objectId === id);
    if (old?.admin && !input.enabled) throw new ApiError(403, "forbidden", "configured administrators cannot be disabled");
    const user: AdminUser = { objectId: id, email: input.email, enabled: old?.admin || input.enabled, admin: old?.admin ?? false, source: "managed", updatedAt: new Date().toISOString() };
    if (old) Object.assign(old, user); else this.users.push(user);
    return delay({ ...user });
  }
  getRelease(): Promise<ReleaseInfo | null> {
    return delay({ version: "0.7.0", targets: ["windows-x64", "darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] });
  }
  getDownload(target: string): Promise<ReleaseDownload> {
    const control = location.origin;
    return delay({ address: `${control}/v1/release/${target}?ticket=mock-ticket`, control, sha256: "0".repeat(64) });
  }

  // ---- commands

  async sendPrompt(id: string, text: string, intent: "queue" | "steer") {
    const r = this.must(id);
    if (r.turn && intent === "steer") {
      // A steer goes into the running turn. The agent reads it at its next step.
      this.emit(r, { type: "item.upsert", item: { kind: "user_message", id: this.id(r, "user"), text } });
      return;
    }
    if (r.turn) {
      r.queue = [...r.queue, { id: this.id(r, "prompt"), text, intent: "queue", status: "queued" }];
      this.emit(r, { type: "queue.changed", queue: r.queue });
      return;
    }
    void this.startPrompt(r, text);
  }

  async listModels(_harness: string): Promise<ModelChoices> {
    return delay({ ...MODELS, models: MODELS.models.slice() }, 150);
  }

  async configure(id: string, settings: { model: string }) {
    const r = this.must(id);
    if (!MODELS.models.some((m) => m.id === settings.model)) throw new ApiError(400, "model_not_available", `the model "${settings.model}" is not available for your account`);
    this.choose(r, settings.model);
    return delay(undefined, 80);
  }

  async setApprovalMode(id: string, approvalMode: ApprovalMode) {
    const r = this.must(id);
    this.emit(r, { type: "config", config: { approvalMode, approvalStatus: "pending", approvalError: undefined } });
    setTimeout(() => {
      if (r.rec.summary.config.approvalMode !== approvalMode || r.rec.summary.config.approvalStatus !== "pending") return;
      this.emit(r, { type: "config", config: { approvalMode, approvalStatus: "applied", approvalError: undefined } });
    }, 250);
    return delay(undefined, 80);
  }

  /** The model choice of the mock: "pending" now, the answer of the agent after some time (a different choice makes it void). */
  private choose(r: Runtime, model: string) {
    this.emit(r, { type: "config", config: { desiredModel: model, configStatus: "pending", configError: undefined } });
    setTimeout(() => {
      if (r.rec.summary.config.desiredModel !== model) return;
      if (model === REFUSED_MODEL) this.emit(r, { type: "config", config: { desiredModel: model, configStatus: "rejected", configError: `the agent does not accept the model ${model}` } });
      else this.emit(r, { type: "config", config: { model, desiredModel: model, configStatus: "applied", configError: undefined } });
    }, 900);
  }

  async retryPrompt(id: string, promptId: string, model?: string) {
    const r = this.must(id);
    const failure = r.failure;
    if (!failure || failure.promptId !== promptId) throw new ApiError(409, "conflict", "only the last prompt can be retried, and only if it failed");
    if (model) {
      if (!MODELS.models.some((m) => m.id === model)) throw new ApiError(400, "model_not_available", `the model "${model}" is not available for your account`);
      this.choose(r, model);
    }
    // The prompt is in the queue again: the failure is over, and the turn runs.
    this.emit(r, { type: "queue.changed", queue: [{ id: promptId, text: failure.content, intent: "queue", status: "processing" }] });
    setTimeout(() => {
      this.emit(r, { type: "queue.changed", queue: [] });
      void this.runTurn(r, (signal) => this.replyScript(r, failure.content, signal));
    }, 400);
    return delay(undefined, 80);
  }

  async cancelPrompt(id: string, promptId: string) {
    const r = this.must(id);
    r.queue = r.queue.filter((p) => p.id !== promptId);
    this.emit(r, { type: "queue.changed", queue: r.queue });
  }

  async answerRequest(id: string, requestId: string, decision: RequestDecision) {
    const r = this.must(id);
    const req = r.rec.requests.find((q) => q.id === requestId);
    if (!req) return;
    const outcome = decision.type === "deny" ? "denied" : decision.type === "answer" ? "answered" : "allowed";
    this.emit(r, { type: "request.closed", requestId, outcome });
    this.setStatus(r, "running", "none");
    void this.runTurn(r, (signal) => this.afterRequest(r, req, decision, signal), true);
  }

  async interrupt(id: string) {
    const r = this.must(id);
    r.turn?.abort();
  }

  async pause(id: string) {
    const r = this.must(id);
    r.turn?.abort();
    await delay(null, 200);
    this.setStatus(r, "paused", "none");
  }

  async resume(id: string) {
    const r = this.must(id);
    delete r.rec.summary.archivedAt;
    this.setStatus(r, "starting", "none");
    await delay(null, 1200);
    this.setStatus(r, "idle", "none");
  }

  async move(id: string, backendId: string) {
    const r = this.must(id);
    const target = BACKENDS.find((b) => b.id === backendId);
    if (!target) return;
    r.turn?.abort();
    const before = r.rec.summary.status === "running" ? "idle" : r.rec.summary.status;
    this.setStatus(r, "moving", "none");
    await delay(null, 2500);
    r.rec.summary.backend = target;
    this.setStatus(r, before === "moving" ? "idle" : before, "none", target);
  }

  async archiveSession(id: string, archived: boolean) {
    const r = this.rt.get(id);
    if (!r) return;
    await delay(null, 150);
    r.rec.summary.archivedAt = archived ? Date.now() : undefined;
    this.setStatus(r, archived ? "archived" : "paused", "none");
  }

  async markRead(id: string) {
    const r = this.rt.get(id);
    if (!r) return;
    const s = r.rec.summary;
    if (!s.unread && s.attention !== "review") return;
    s.unread = false;
    if (s.attention === "review") this.setStatus(r, s.status, "none");
    else this.notifyList();
  }

  async createSession(input: NewSessionInput) {
    const id = `new${++this.n}`;
    const h = HARNESSES.find((x) => x.id === input.harness) ?? HARNESSES[0]!;
    const project = PROJECTS.find((p) => p.id === (input.projectId ?? "p-personal"))!;
    const now = Date.now();
    const rec: MockSession = {
      summary: {
        id, title: input.prompt.split("\n")[0]!.slice(0, 60) || "New session", project, repos: input.repos,
        harness: h.id, harnessLabel: h.label, backend: BACKENDS.find((b) => b.id === input.backendId) ?? BACKENDS[0]!,
        mode: "chat", status: "starting", attention: "none", unread: false, createdAt: now, updatedAt: now,
        capabilities: h.capabilities,
        config: {
          ...h.config,
          approvalMode: input.approvalMode ?? "auto",
          approvalStatus: "applied",
          ...(input.model ? { desiredModel: input.model, configStatus: "pending" as const } : {}),
        },
        ...(input.sandboxId ? { sandboxId: input.sandboxId } : {}),
      },
      items: [], requests: [], usage: { source: "none", requests: 0, subscriptionRequests: 0, unpricedRequests: 0, contextUsed: 0, contextSize: 200_000 },
    };
    const r: Runtime = { rec, seq: 0, listeners: new Set(), queue: [], openItems: new Set(), sandboxId: input.sandboxId };
    this.rt.set(id, r);
    if (input.model) this.choose(r, input.model);
    if (input.newSandbox) {
      // The mock of phase 3d: the session exists at once, the sandbox comes some seconds later.
      // 0.20.0: a name is not unique; the ID tells two sandboxes of one name apart.
      const name = input.sandboxName || input.prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").split("-").filter(Boolean).slice(0, 4).join("-").replace(/^[^a-z]+/, "").slice(0, 30) || "chat";
      const sandboxId = `sbx_${name}${id}`;
      r.sandboxId = sandboxId;
      rec.summary.sandboxId = sandboxId;
      const computer = input.computerId ? this.computers.find((c) => c.id === input.computerId) : undefined;
      this.sandboxes.push({ id: sandboxId, name, backend: computer ? BACKENDS[0]! : BACKENDS[2]!, location: computer?.name ?? "westeurope", state: "starting", reachable: false, chatSessionId: id, owned: true, hasAgent: false, updatedAt: now, createdAt: now, labels: {}, repos: input.repos, harness: input.harness });
      this.upsert(r, { kind: "user_message", id: this.id(r, "user"), text: input.prompt });
      this.upsert(r, { kind: "notice", id: this.id(r, "notice"), text: `Making the sandbox ${name}.`, level: "info" });
      this.notifyList();
      setTimeout(() => {
        this.setSandbox(sandboxId, { state: "running", reachable: true });
        void this.failIfBlocked(r, input.prompt).then((failed) => { if (!failed) void this.runTurn(r, (signal) => this.replyScript(r, input.prompt, signal)); });
      }, 2500);
      return delay({ id }, 300);
    }
    this.notifyList();
    setTimeout(() => void this.startPrompt(r, input.prompt, 1500), 50);
    return delay({ id, ...(input.sandboxId ? { bridge: { state: "started" as const } } : {}) }, 300);
  }

  // ---- the mock runtime

  private must(id: string) {
    const r = this.rt.get(id);
    if (!r) throw new Error(`no session ${id}`);
    return r;
  }
  private id(r: Runtime, kind: string) { return `${r.rec.summary.id}_${kind}_live${++this.n}`; }
  private notifyList() { for (const l of this.listListeners) l(); }

  /** Apply an event to the mock record, then send it to the subscribers. */
  private emit(r: Runtime, e: StreamEvent | Omit<Extract<StreamEvent, { seq: number }>, "seq">) {
    let ev: StreamEvent;
    if (e.type === "draft") {
      ev = e as StreamEvent;
      const d = e as Extract<StreamEvent, { type: "draft" }>;
      r.draft = { id: d.itemId, kind: d.kind, text: d.text };
    } else {
      const d = { ...(e as object), seq: ++r.seq } as Extract<StreamEvent, { seq: number }>;
      ev = d;
      const s = r.rec.summary;
      switch (d.type) {
        case "item.upsert": {
          const i = r.rec.items.findIndex((x) => x.id === d.item.id);
          if (i >= 0) r.rec.items[i] = d.item; else r.rec.items.push(d.item);
          if (r.draft?.id === d.item.id) r.draft = undefined;
          if ((d.item.kind === "assistant_message" || d.item.kind === "user_message") && !d.item.parentItemId) s.lastText = previewText(d.item.text);
          s.updatedAt = Date.now();
          break;
        }
        case "request.opened": r.rec.requests = [...r.rec.requests, d.request]; break;
        case "request.closed": r.rec.requests = r.rec.requests.filter((q) => q.id !== d.requestId); break;
        case "session.changed": s.status = d.status; s.attention = d.attention; s.updatedAt = Date.now(); break;
        case "usage": r.rec.usage = d.usage; break;
        case "queue.changed": if (d.queue.length > 0) r.failure = undefined; break;
        case "config": s.config = { ...s.config, ...d.config }; break;
        case "failure": r.failure = d.failure; break;
      }
    }
    for (const l of r.listeners) l(ev);
    if (ev.type === "session.changed" || (ev.type === "item.upsert" && !ev.item.parentItemId)) this.notifyList();
  }
  private setStatus(r: Runtime, status: SessionSummary["status"], attention: SessionSummary["attention"], backend?: Backend) {
    this.emit(r, { type: "session.changed", status, attention, ...(backend ? { backend } : {}) });
  }
  private upsert(r: Runtime, item: Item) {
    if (item.kind === "tool_call" || item.kind === "subagent") {
      if (item.status === "running") r.openItems.add(item.id); else r.openItems.delete(item.id);
    }
    this.emit(r, { type: "item.upsert", item });
  }

  /** Stream a text as draft frames at about 20 frames each second, then one durable upsert. */
  private async stream(r: Runtime, kind: "assistant_message" | "reasoning", full: string, signal: AbortSignal, charsPerFrame = 9) {
    const id = this.id(r, kind === "reasoning" ? "reason" : "asst");
    let shown = "";
    try {
      for (let i = 0; i < full.length; i += charsPerFrame) {
        shown = full.slice(0, i + charsPerFrame);
        this.emit(r, { type: "draft", itemId: id, kind, text: shown });
        await sleep(50, signal);
      }
      this.upsert(r, { kind, id, text: full });
    } catch (e) {
      if (shown) this.upsert(r, { kind, id, text: shown });
      throw e;
    }
  }

  /** A running shell tool call whose output grows, line by line. */
  private async shell(r: Runtime, name: string, command: string, output: string, signal: AbortSignal, msPerLine = 120, id = this.id(r, "tool")) {
    const lines = output.split("\n");
    this.upsert(r, { kind: "tool_call", id, name, status: "running", detail: { type: "shell", command, cwd: "/workspace/sand", output: "" } });
    for (let i = 1; i <= lines.length; i++) {
      await sleep(msPerLine, signal);
      this.upsert(r, { kind: "tool_call", id, name, status: "running", detail: { type: "shell", command, cwd: "/workspace/sand", output: lines.slice(0, i).join("\n") } });
    }
    this.upsert(r, { kind: "tool_call", id, name, status: "completed", detail: { type: "shell", command, cwd: "/workspace/sand", output, exitCode: 0 } });
  }

  private async runTurn(r: Runtime, body: (signal: AbortSignal) => Promise<void>, keepStatus = false) {
    const ctl = new AbortController();
    r.turn = ctl;
    if (!keepStatus && r.rec.summary.status !== "running") this.setStatus(r, "running", "none");
    try {
      await body(ctl.signal);
      r.turn = undefined;
      this.bumpUsage(r);
      this.setStatus(r, "idle", "review");
    } catch {
      r.turn = undefined;
      // An interrupt: close the open items and keep the partial text.
      if (r.draft) this.upsert(r, { kind: r.draft.kind, id: r.draft.id, text: r.draft.text });
      for (const iid of [...r.openItems]) {
        const it = r.rec.items.find((x) => x.id === iid);
        if (it && (it.kind === "tool_call" || it.kind === "subagent")) this.upsert(r, { ...it, status: "canceled" } as Item);
      }
      if (r.rec.summary.status !== "paused" && r.rec.summary.status !== "moving") this.setStatus(r, "idle", "none");
    }
    const next = r.queue[0];
    if (next && r.rec.summary.status === "idle") {
      r.queue = r.queue.slice(1);
      this.emit(r, { type: "queue.changed", queue: r.queue });
      void this.startPrompt(r, next.text);
    }
  }

  private bumpUsage(r: Runtime) {
    const u: Usage = r.rec.usage;
    this.emit(r, { type: "usage", usage: { ...u, source: "requests", requests: u.requests + 1, inputTokens: (u.inputTokens ?? 0) + 12_400, cachedInputTokens: (u.cachedInputTokens ?? 0) + 11_000, outputTokens: (u.outputTokens ?? 0) + 860, costUsd: (u.costUsd ?? 0) + 0.031, contextUsed: Math.min((u.contextSize ?? 200_000) - 1000, (u.contextUsed ?? 0) + 9_800) } });
  }

  private async startPrompt(r: Runtime, text: string, bootMs = 0) {
    const s = r.rec.summary;
    this.upsert(r, { kind: "user_message", id: this.id(r, "user"), text });
    if (s.status === "paused" || s.status === "starting" || bootMs) {
      this.setStatus(r, "starting", "none");
      await sleep(bootMs || 1500);
    }
    if (await this.failIfBlocked(r, text)) return;
    void this.runTurn(r, (signal) => this.replyScript(r, text, signal));
  }

  /** A prompt with the word "fail" fails when the model is the blocked one: the failure panel and a retry. */
  private async failIfBlocked(r: Runtime, text: string): Promise<boolean> {
    const s = r.rec.summary;
    if (!/\bfail\b/i.test(text) || (s.config.desiredModel ?? s.config.model) !== BLOCKED_MODEL) return false;
    this.setStatus(r, "running", "none");
    await sleep(600);
    const model = s.config.desiredModel ?? s.config.model;
    const error = "400 model_not_available_for_integrator: the model is not supported for your organization";
    const promptId = this.id(r, "prompt");
    this.upsert(r, { kind: "notice", id: `${promptId}_notice`, level: "error", text: `The prompt failed with the model ${model}: ${error}

The provider does not let your account, your organization policy, or this client use this model. Select a different model, then select Retry.` });
    this.emit(r, { type: "failure", queue: [], failure: { promptId, content: text, error, model, recovery: "The provider does not let your account, your organization policy, or this client use this model. Select a different model, then select Retry." } as PromptFailure });
    this.setStatus(r, "idle", "error");
    return true;
  }

  // ---- scripts

  private async liveScript(r: Runtime) {
    const signal = r.turn!.signal;
    await sleep(700, signal);
    await this.stream(r, "reasoning", LIVE_REASONING, signal, 6);
    await this.shell(r, "Bash", "bun test test/bridge", LIVE_TEST_OUTPUT, signal, 180);
    const todo = r.rec.items.find((i) => i.kind === "todo");
    if (todo && todo.kind === "todo") {
      this.upsert(r, { ...todo, entries: todo.entries.map((e, i) => ({ ...e, status: i < todo.entries.length - 1 ? "completed" : "in_progress" })) });
    }
    await this.shell(r, "Bash", "sleep 5 && curl -s localhost:8787/healthz", "control plane restarted (pid 4121)\nbridge: stream closed, retry in 250 ms\nbridge: stream closed, retry in 500 ms\nbridge: connected after=1841\n{\"ok\":true,\"seq\":1847}", signal, 700);
    await sleep(400, signal);
    // The to-do list changes again: the side panel and the transcript line follow it.
    const todo2 = r.rec.items.find((i) => i.kind === "todo");
    if (todo2 && todo2.kind === "todo") this.upsert(r, { ...todo2, entries: todo2.entries.map((e) => ({ ...e, status: "completed" })) });
    await this.stream(r, "assistant_message", LIVE_ANSWER, signal, 7);
  }

  private async replyScript(r: Runtime, prompt: string, signal: AbortSignal) {
    await sleep(500, signal);
    await this.stream(r, "reasoning", `The owner asks: "${prompt.slice(0, 80)}". I check the working tree first, then answer.`, signal, 8);
    await this.shell(r, "bash", "git diff --stat", " src/control/stream.ts      | 18 +++++++++++++-----\n test/control/stream.test.ts | 16 ++++++++++++++++\n 2 files changed, 29 insertions(+), 5 deletions(-)", signal, 200);
    await sleep(300, signal);
    await this.stream(r, "assistant_message", `This is a **mock** answer to your prompt. The real agent would work on it here.\n\n- The working tree has 2 changed files.\n- I did not commit.\n\nAsk again to see another mock turn.`, signal, 6);
  }

  private async afterRequest(r: Runtime, req: AgentRequest, d: RequestDecision, signal: AbortSignal) {
    const tool = req.toolCallItemId ? r.rec.items.find((i) => i.id === req.toolCallItemId) : undefined;
    if (req.kind === "permission" && tool?.kind === "tool_call" && tool.detail.type === "shell") {
      if (d.type === "deny") {
        this.upsert(r, { ...tool, status: "failed", error: "Denied by the owner" + (d.message ? `: ${d.message}` : "") });
        await sleep(300, signal);
        await this.stream(r, "assistant_message", "OK. I did not run the tests. The change is ready for your review on the branch `sse-heartbeat`.", signal, 6);
        return;
      }
      await this.shell(r, tool.name, tool.detail.command, TEST_OUTPUT, signal, 110, tool.id);
      await sleep(300, signal);
      await this.stream(r, "assistant_message", "All 7 control tests pass, and the typecheck is clean. I committed the change as `Add a heartbeat frame to the session stream (Fixes #214)`.", signal, 7);
      return;
    }
    if (tool?.kind === "tool_call" && d.type === "answer") {
      const answers = (req.questions ?? []).map((q, i) => ({ [q.header ?? q.id]: d.values[i] ?? [] }));
      this.upsert(r, { ...tool, status: "completed", detail: { type: "other", title: "Ask the owner", input: { questions: req.questions?.length ?? 0 }, output: answers } });
      await sleep(400, signal);
      const first = d.values[0]?.[0] ?? "the first option";
      await this.stream(r, "assistant_message", `Thank you. I will use **${first}** and support ${(d.values[1] ?? []).join(" and ") || "SQLite"}. I start with the migration file now.`, signal, 7);
      return;
    }
    await this.stream(r, "assistant_message", "Thank you. I continue.", signal, 6);
  }
}

export function itemText(it: Item): string {
  switch (it.kind) {
    case "user_message": case "assistant_message": case "reasoning": return it.text;
    case "tool_call": {
      const d = it.detail;
      if (d.type === "shell") return `${d.command}\n${d.output ?? ""}`;
      if (d.type === "search") return d.query;
      if (d.type === "fetch") return d.url;
      if (d.type === "other") return `${d.title ?? it.name} ${JSON.stringify(d.input ?? "")}`;
      return d.path + (d.type === "edit" ? "\n" + (d.diff ?? "") : "");
    }
    case "todo": return it.entries.map((e) => e.text).join("\n");
    case "subagent": return it.title ?? "";
    case "background_job": return it.label;
    case "compaction": return "";
    case "notice": return it.text;
  }
}

const MOCK_STEPS: { step: string; lines?: string[]; error?: string }[] = [
  { step: "compute", lines: ["Making the azure compute with the image sandmock.azurecr.io/sand-base:0.7.0."] },
  { step: "connect", lines: ["Writing the sandbox token, the Git settings, and the model settings."] },
  { step: "clone", lines: ["Cloning acme/web.", "Cloning acme/private.", "The clone of acme/private failed: fatal: repository not found"], error: "The clone of acme/private failed: fatal: repository not found" },
  { step: "mcp" },
  { step: "agent-setup", lines: ["Setting up the agent omp."] },
  { step: "link", lines: ["Starting the connection program (sand-link)."] },
  { step: "bridge", lines: ["Starting the chat bridge of the agent omp.", "The bridge started. The agent connects in some seconds."] },
];

/** The rows of a mock sandbox: an older stop, then a start whose steps end one by one from `start`. */
function mockActivity(id: string, start: number, now: number): ActivityEvent[] {
  const out: ActivityEvent[] = [];
  const add = (at: number, type: string, data: Record<string, unknown>) => out.push({ seq: out.length + 1, at: new Date(at).toISOString(), type, data });
  add(start - 86_400_000, "sandbox.lifecycle", { action: "create", actor: "user:mock" });
  add(start - 3_600_000, "sandbox.lifecycle", { action: "stop", actor: "user:mock" });
  const runId = `run_${id}`;
  MOCK_STEPS.forEach((s, i) => {
    const begin = start + i * 1500;
    if (begin > now) return;
    add(begin, "startup.step", { runId, run: "start", step: s.step, source: "control", state: "started" });
    const end = begin + 1500;
    if (end > now) return;
    add(end, "startup.step", {
      runId, run: "start", step: s.step, source: "control", state: s.error ? "failed" : "done", ms: 1500,
      ...(s.error ? { message: s.error } : {}), ...(s.lines ? { lines: s.lines } : {}),
    });
    if (s.step === "compute") add(end, "sandbox.lifecycle", { action: "start", actor: "user:mock" });
  });
  return out;
}
