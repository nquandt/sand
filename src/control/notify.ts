import { redactSecrets } from "./redact.ts";
import type { SessionStore } from "./sessions/store.ts";
import type { NotificationCandidate } from "./sessions/store.ts";
import type { Sealer } from "./seal.ts";
import type { NotificationKind, NotificationOutboxEntry, Store } from "./store.ts";

export const TEAMS_PROVIDER = "notify:teams";
export const NOTIFICATION_EVENTS: readonly NotificationKind[] = ["needs_input", "permission", "escalated", "turn_failed", "turn_done"];
const DEFAULT_EVENTS: NotificationKind[] = ["needs_input", "permission", "escalated", "turn_failed"];
const DEFAULT_HOSTS = ["logic.azure.com", "powerplatform.com"];
const RETRY_BACKOFF_MS = [30_000, 120_000, 600_000];
const MAX_RETRIES = 5;
const MAX_CARD_BYTES = 28 * 1024;
const CONFIG_CONTEXT = (owner: string) => `${owner}/${TEAMS_PROVIDER}`;

type TeamsConfig = { url: string; events: NotificationKind[]; text: boolean };

export type NotifyFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface NotifySettings {
  configured: boolean;
  /** The secret itself is never returned; this is only its presence. */
  url: "set" | "not set";
  host: string | null;
  events: NotificationKind[];
  text: boolean;
  defaultChannel: boolean;
  lastError: string | null;
}

export interface TeamsNotice {
  kind: NotificationKind;
  sandboxName: string;
  sessionTitle: string;
  sessionId: string;
  requestId?: string;
  text?: string;
  note?: string;
  toolName?: string;
  link: string;
  at: string;
  /** False for the deployment-wide channel, which must not receive question content. */
  textEnabled: boolean;
}

export class NotifyConfigurationError extends Error {}

export class NotifyDeliveryError extends Error {}

export function parseNotifyHosts(value?: string): string[] {
  if (!value?.trim()) return [...DEFAULT_HOSTS];
  const hosts = value.split(",").map((entry) => entry.trim().toLowerCase().replace(/^\./, "")).filter(Boolean);
  if (hosts.length === 0 || hosts.some((host) => !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(host))) {
    throw new Error("SAND_NOTIFY_HOSTS must be a comma-separated list of DNS host names");
  }
  return [...new Set(hosts)];
}

/** A refusal reason safe to return to a caller; never include the supplied URL. */
export function checkTeamsWebhook(value: string, hosts: readonly string[] = DEFAULT_HOSTS): string | null {
  if (value.length > 2048) return "the Teams Workflows URL is longer than 2048 characters";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "the Teams Workflows URL is invalid";
  }
  if (url.protocol !== "https:") return "the Teams Workflows URL must use HTTPS";
  if (url.username || url.password) return "the Teams Workflows URL must not contain credentials";
  const hostname = url.hostname.toLowerCase();
  const allowed = hosts.some((entry) => {
    const host = entry.toLowerCase().replace(/^\./, "");
    return hostname === host || hostname.endsWith(`.${host}`);
  });
  return allowed ? null : "the Teams Workflows host is not allowed by this deployment";
}

/** Render the Workflows `message` envelope with a single Adaptive Card and no answer controls. */
export function renderTeamsCard(notice: TeamsNotice): string {
  const sandboxName = safeText(notice.sandboxName, 200);
  const sessionTitle = safeText(notice.sessionTitle, 200);
  const kindLabel = kindName(notice.kind);
  const title = notice.kind === "needs_input"
    ? `Sandbox ${sandboxName} needs your answer`
    : notice.kind === "permission"
      ? `Sandbox ${sandboxName} needs a permission decision`
      : notice.kind === "escalated"
        ? `Sandbox ${sandboxName} escalated a request`
        : notice.kind === "turn_failed"
          ? `Sandbox ${sandboxName} needs attention`
          : `Sandbox ${sandboxName} finished a turn`;
  const facts: { title: string; value: string }[] = [
    { title: "Sandbox", value: sandboxName },
    ...(notice.textEnabled && sessionTitle ? [{ title: "Session", value: sessionTitle }] : []),
    { title: "Kind", value: kindLabel },
    { title: "Waiting since", value: formatTime(notice.at) },
  ];
  const body: Record<string, unknown>[] = [
    { type: "TextBlock", text: safeText(title, 400), weight: "Bolder", wrap: true },
    { type: "FactSet", facts },
  ];
  if (notice.textEnabled && notice.kind === "permission" && notice.toolName) {
    body.push({ type: "TextBlock", text: `Tool: ${safeText(notice.toolName, 100)}`, wrap: true });
  } else if (notice.textEnabled && notice.kind !== "permission" && notice.text) {
    body.push({ type: "TextBlock", text: safeText(notice.text, 500), wrap: true });
  }
  if (notice.textEnabled && notice.note) body.push({ type: "TextBlock", text: safeText(notice.note, 1000), wrap: true });
  const payload = {
    type: "message",
    attachments: [{
      contentType: "application/vnd.microsoft.card.adaptive",
      content: {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
        type: "AdaptiveCard",
        version: "1.4",
        body,
        actions: [{ type: "Action.OpenUrl", title: "Answer in Sand", url: safeText(notice.link, 2048) }],
      },
    }],
  };
  const result = JSON.stringify(payload);
  if (new TextEncoder().encode(result).byteLength > MAX_CARD_BYTES) throw new Error("the Teams card exceeds 28 KB");
  return result;
}

function safeText(value: string, max: number): string {
  return redactSecrets(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").slice(0, max);
}

function kindName(kind: NotificationKind): string {
  switch (kind) {
    case "needs_input": return "Needs input";
    case "permission": return "Permission";
    case "escalated": return "Escalated";
    case "turn_failed": return "Turn failed";
    case "turn_done": return "Turn complete";
  }
}

function formatTime(at: string): string {
  const time = new Date(at);
  if (!Number.isFinite(time.getTime())) return safeText(at, 40);
  return `${time.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function requestText(request: NotificationCandidate["request"]): string | undefined {
  const questions = request?.questions?.map((question) => question.text).filter(Boolean) ?? [];
  const text = questions.length ? questions.join("\n") : request?.title;
  return text ? safeText(text, 500) : undefined;
}

function safeToolName(request: NotificationCandidate["request"]): string | undefined {
  const match = request?.title.match(/\ballow\s+tool:\s*([A-Za-z0-9_.\/-]{1,100})/i);
  return match?.[1];
}

function dedupeKey(candidate: NotificationCandidate): string {
  return JSON.stringify(candidate.requestId
    ? [candidate.sessionId, candidate.requestId, candidate.kind]
    : [candidate.sessionId, candidate.promptId, candidate.kind]);
}

function responseRetryAfter(response: Response, now: number): number | undefined {
  const value = response.headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export interface TeamsNotificationOptions {
  store: Store;
  sealer: Sealer;
  defaultUrl?: string;
  allowedHosts?: readonly string[];
  delaySeconds?: number;
  publicUrl?: () => string | undefined;
  now?: () => Date;
  fetch?: NotifyFetch;
}

/** Owner-scoped sealed configuration, durable outbox, Adaptive Card sender, and trigger sweep. */
export class TeamsNotifications {
  private readonly defaultUrl: string | undefined;
  private readonly hosts: readonly string[];
  private readonly delaySeconds: number;
  private readonly publicUrl: () => string | undefined;
  private readonly now: () => Date;
  private readonly doFetch: NotifyFetch;
  private sweepRunning: Promise<void> | null = null;

  constructor(private readonly options: TeamsNotificationOptions) {
    this.hosts = options.allowedHosts ?? DEFAULT_HOSTS;
    if (options.defaultUrl && checkTeamsWebhook(options.defaultUrl, this.hosts)) {
      throw new Error("SAND_NOTIFY_TEAMS_URL is not an allowed Teams Workflows URL");
    }
    this.defaultUrl = options.defaultUrl;
    this.delaySeconds = Math.max(0, options.delaySeconds ?? 120);
    this.publicUrl = options.publicUrl ?? (() => undefined);
    this.now = options.now ?? (() => new Date());
    this.doFetch = options.fetch ?? fetch;
  }

  async settings(owner: string): Promise<NotifySettings> {
    const config = await this.ownerConfig(owner);
    return {
      configured: config !== null,
      url: config ? "set" : "not set",
      host: config ? new URL(config.url).hostname : null,
      events: config?.events ?? [...DEFAULT_EVENTS],
      text: config?.text ?? false,
      defaultChannel: !config && this.defaultUrl !== undefined,
      lastError: await this.options.store.lastNotificationError(owner),
    };
  }

  async set(owner: string, input: { url?: string; events?: unknown; text?: unknown }): Promise<NotifySettings> {
    const existing = await this.ownerConfig(owner);
    const url = input.url ?? existing?.url;
    if (typeof url !== "string") throw new NotifyConfigurationError('"url" must be a string');
    const reason = input.url === undefined ? null : checkTeamsWebhook(url, this.hosts);
    if (reason) throw new NotifyConfigurationError(reason);
    const events = input.events === undefined ? existing?.events ?? [...DEFAULT_EVENTS] : parseEvents(input.events);
    if (input.text !== undefined && typeof input.text !== "boolean") throw new NotifyConfigurationError('"text" must be a boolean');
    const config: TeamsConfig = { url, events, text: input.text === undefined ? existing?.text ?? true : input.text };
    const sealed = await this.options.sealer.seal(JSON.stringify(config), CONFIG_CONTEXT(owner));
    const at = this.now().toISOString();
    await this.options.store.putCredential({
      userId: owner, provider: TEAMS_PROVIDER, sealed, status: "ok", refreshAt: null, lastError: null, updatedAt: at,
    });
    await this.audit(owner, "notify.config", { provider: "teams", configured: true, host: new URL(url).hostname });
    return this.settings(owner);
  }

  async remove(owner: string): Promise<NotifySettings> {
    const removed = await this.options.store.deleteCredential(owner, TEAMS_PROVIDER);
    await this.audit(owner, "notify.config", { provider: "teams", configured: false, outcome: removed ? "removed" : "not_set" });
    return this.settings(owner);
  }

  async sendTest(owner: string): Promise<{ status: number }> {
    const config = await this.ownerConfig(owner);
    if (!config) throw new NotifyConfigurationError("set a personal Teams webhook before testing it");
    const now = this.now();
    const base = (this.publicUrl() ?? "").replace(/\/+$/, "");
    const notice: TeamsNotice = {
      kind: "needs_input", sandboxName: "Sand", sessionTitle: "Teams notification test", sessionId: "test",
      text: "This is a test notification from Sand.", link: `${base}/settings`, at: now.toISOString(), textEnabled: config.text,
    };
    const result = await this.post(config.url, notice);
    await this.audit(owner, "notify.send", { kind: "test", host: new URL(config.url).hostname, status: result.status, outcome: result.ok ? "sent" : "failed" });
    if (result.status === "network_error" || !result.ok) throw new NotifyDeliveryError(`Teams webhook test failed with status ${result.status}`);
    return { status: result.status };
  }

  /** Called by the control plane's writer sweep (also once on startup to resume persisted work). */
  sweep(sessions: SessionStore): Promise<void> {
    if (this.sweepRunning) return this.sweepRunning;
    const run = this.runSweep(sessions).finally(() => { this.sweepRunning = null; });
    this.sweepRunning = run;
    return run;
  }

  private async runSweep(sessions: SessionStore): Promise<void> {
    const now = this.now();
    const nowIso = now.toISOString();
    const candidates = await sessions.notificationCandidates(nowIso, this.delaySeconds);
    const byKey = new Map<string, NotificationCandidate>();
    for (const candidate of candidates) {
      const config = await this.destination(candidate.ownerUserId);
      if (!config || !config.events.includes(candidate.kind)) continue;
      const key = dedupeKey(candidate);
      byKey.set(key, candidate);
      await this.options.store.enqueueNotification({
        id: `ntf_${crypto.randomUUID()}`, owner: candidate.ownerUserId, sessionId: candidate.sessionId,
        requestId: candidate.requestId, promptId: candidate.promptId, kind: candidate.kind, dueAt: candidate.dueAt,
        dedupeKey: key, createdAt: nowIso, updatedAt: nowIso,
      });
    }

    const due = await this.options.store.dueNotifications(nowIso, 200);
    let sentThisSweep = 0;
    for (const entry of due) {
      const candidate = byKey.get(entry.dedupeKey);
      if (!candidate) {
        await this.finish(entry, nowIso, null, null);
        continue;
      }
      const destination = await this.destination(entry.owner);
      if (!destination || !destination.events.includes(entry.kind)) {
        await this.finish(entry, nowIso, null, null);
        continue;
      }
      if (sentThisSweep >= 4) continue;
      const rate = await this.options.store.notificationAttempts(entry.owner, new Date(now.getTime() - 3_600_000).toISOString());
      if (rate.count >= 30) {
        const dueAt = rate.oldestAt ? new Date(Date.parse(rate.oldestAt) + 3_600_000).toISOString() : new Date(now.getTime() + 3_600_000).toISOString();
        await this.options.store.updateNotificationAttempt({ ...entry, dueAt, updatedAt: nowIso });
        continue;
      }
      sentThisSweep += 1;
      const sandbox = candidate.sandboxId ? await this.options.store.getSandbox(entry.owner, candidate.sandboxId) : null;
      const text = candidate.kind === "permission" ? undefined : requestText(candidate.request);
      const base = (this.publicUrl() ?? "").replace(/\/+$/, "");
      const notice: TeamsNotice = {
        kind: candidate.kind,
        sandboxName: sandbox?.name ?? (candidate.sessionTitle || "session"),
        sessionTitle: candidate.sessionTitle,
        sessionId: candidate.sessionId,
        ...(candidate.requestId ? { requestId: candidate.requestId } : {}),
        ...(text ? { text } : {}),
        ...(candidate.note ? { note: candidate.note } : {}),
        ...(candidate.kind === "permission" && safeToolName(candidate.request) ? { toolName: safeToolName(candidate.request) } : {}),
        link: `${base}/s/${encodeURIComponent(candidate.sessionId)}`,
        at: candidate.at,
        textEnabled: destination.text,
      };
      const result = await this.post(destination.url, notice);
      const attempted = this.now();
      const attemptedAt = attempted.toISOString();
      const attempts = entry.attempts + 1;
      const transient = result.status === "network_error" || result.status === 429 || (typeof result.status === "number" && result.status >= 500);
      const retry = !result.ok && transient && attempts <= MAX_RETRIES;
      const dueAt = retry
        ? new Date(attempted.getTime() + (result.retryAfterMs ?? RETRY_BACKOFF_MS[Math.min(attempts - 1, RETRY_BACKOFF_MS.length - 1)]!)).toISOString()
        : entry.dueAt;
      const finishedAt = result.ok || !retry ? attemptedAt : null;
      await this.audit(entry.owner, "notify.send", {
        owner: `user:${entry.owner}`, sessionId: entry.sessionId, requestId: entry.requestId,
        kind: entry.kind, host: new URL(destination.url).hostname, status: result.status,
        outcome: result.ok ? "sent" : retry ? "retry" : "failed",
      });
      await this.options.store.updateNotificationAttempt({
        ...entry,
        attempts,
        dueAt,
        sentAt: result.ok ? attemptedAt : entry.sentAt,
        lastAttemptAt: attemptedAt,
        lastStatus: String(result.status),
        finishedAt,
        updatedAt: attemptedAt,
      });
    }
  }

  private async finish(entry: NotificationOutboxEntry, at: string, status: string | null, sentAt: string | null): Promise<void> {
    await this.options.store.updateNotificationAttempt({
      ...entry, dueAt: entry.dueAt, sentAt, lastAttemptAt: entry.lastAttemptAt, lastStatus: status,
      finishedAt: at, updatedAt: at,
    });
  }

  private async destination(owner: string): Promise<{ url: string; events: NotificationKind[]; text: boolean } | null> {
    const config = await this.ownerConfig(owner);
    if (config) return config;
    return this.defaultUrl ? { url: this.defaultUrl, events: [...DEFAULT_EVENTS], text: false } : null;
  }

  private async ownerConfig(owner: string): Promise<TeamsConfig | null> {
    const credential = await this.options.store.getCredential(owner, TEAMS_PROVIDER);
    if (!credential) return null;
    try {
      const value = JSON.parse(await this.options.sealer.open(credential.sealed, CONFIG_CONTEXT(owner))) as Partial<TeamsConfig>;
      const reason = typeof value.url === "string" ? checkTeamsWebhook(value.url, this.hosts) : "invalid";
      if (reason || !Array.isArray(value.events) || typeof value.text !== "boolean") throw new Error();
      return { url: value.url!, events: parseEvents(value.events), text: value.text };
    } catch {
      throw new Error("the stored Teams notification configuration is invalid");
    }
  }

  private async post(url: string, notice: TeamsNotice): Promise<{ ok: boolean; status: number | "network_error"; retryAfterMs?: number }> {
    try {
      const response = await this.doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: renderTeamsCard(notice),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      const retryAfterMs = responseRetryAfter(response, this.now().getTime());
      await response.body?.cancel().catch(() => {});
      return { ok: response.status >= 200 && response.status < 300, status: response.status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
    } catch {
      return { ok: false, status: "network_error" };
    }
  }

  private async audit(owner: string, action: "notify.config" | "notify.send", detail: Record<string, unknown>): Promise<void> {
    await this.options.store.audit({ at: this.now().toISOString(), actor: action === "notify.send" ? "system:sand" : `user:${owner}`, action, detail });
  }
}

function parseEvents(value: unknown): NotificationKind[] {
  if (value === undefined) return [...DEFAULT_EVENTS];
  if (!Array.isArray(value) || value.some((event) => !NOTIFICATION_EVENTS.includes(event as NotificationKind))) {
    throw new NotifyConfigurationError('"events" must contain only known notification kinds');
  }
  return [...new Set(value as NotificationKind[])];
}
