// The mutations of the data layer: one options factory for each command. A view calls `useMutation(factory(api))`;
// code outside a component (the chat commands of a session store) calls `runMutation`. Where it is safe, a mutation
// changes the cache at once (optimistic) and puts the old values back on an error; then it invalidates the keys
// that the command changes. The session stream and the list stream bring the final state.
import { MutationObserver, type MutationOptions, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { NotifyEvent, SandApi, ServiceGrant, ServiceList, TeamsNotifySettings } from "@sand/client-core/api.ts";
import type {
  AdminUser, ApprovalMode, BridgeStart, Computer, NewSessionInput, ReleaseDownload, RequestDecision, SandboxInfo, SandboxOverview,
  SessionSummary, StartedLogin, StreamEvent,
} from "@sand/client-core/types.ts";
import { queryKeys, type SessionListKey } from "./query-keys.ts";
import { patchSessionList, removeFromSessionList, type CachedSession } from "./transcript-cache.ts";
import { writeStreamEvent } from "./queries.ts";
import type { SessionChatApi } from "../components/session-chat.tsx";

/** The values of some queries before an optimistic change, to put them back on an error. */
export type Rollback = [QueryKey, unknown][];

export function restore(client: QueryClient, rollback: Rollback | undefined): void {
  for (const [key, value] of rollback ?? []) client.setQueryData(key, value);
}

/** Change each cached session list; returns the old values. */
async function changeLists(client: QueryClient, change: (list: SessionSummary[], filter: SessionListKey) => SessionSummary[] | undefined): Promise<Rollback> {
  await client.cancelQueries({ queryKey: queryKeys.sessionLists() });
  const rollback: Rollback = [];
  for (const [key, list] of client.getQueriesData<SessionSummary[]>({ queryKey: queryKeys.sessionLists() })) {
    if (!list) continue;
    const next = change(list, key[1] as SessionListKey);
    if (next !== list) {
      rollback.push([key, list]);
      client.setQueryData(key, next);
    }
  }
  return rollback;
}

/** Runs a mutation outside a component. The mutation shows in the mutation cache like one of `useMutation`. */
export function runMutation<TData, TVariables, TResult>(client: QueryClient, options: MutationOptions<TData, Error, TVariables, TResult>, variables: TVariables): Promise<TData> {
  return new MutationObserver<TData, Error, TVariables, TResult>(client, options).mutate(variables);
}

/**
 * Archive or restore a session. Optimistic: an archive takes the row out of the lists of active sessions and marks it
 * archived in the lists with the archived sessions. A restore changes nothing at once (the status before the archive
 * is not known).
 */
export const archiveSessionMutation = (api: SandApi): MutationOptions<void, Error, { id: string; archived: boolean }, Rollback> => ({
  mutationKey: ["archive-session"],
  mutationFn: ({ id, archived }) => api.archiveSession(id, archived),
  onMutate: ({ id, archived }, { client }) => archived
    ? changeLists(client, (list, filter) => filter.archived
      ? patchSessionList(list, id, { status: "archived", archivedAt: Date.now() })
      : removeFromSessionList(list, id))
    : [],
  onError: (_error, _variables, rollback, { client }) => restore(client, rollback),
  onSettled: (_data, _error, _variables, _rollback, { client }) => Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.sessionLists() }),
    client.invalidateQueries({ queryKey: queryKeys.sandboxes() }),
  ]),
});

/** Mark a session read. Optimistic: the row is not unread in each list. */
export const markReadMutation = (api: SandApi): MutationOptions<void, Error, string, Rollback> => ({
  mutationKey: ["mark-read"],
  mutationFn: (id) => api.markRead(id),
  onMutate: (id, { client }) => changeLists(client, (list) => patchSessionList(list, id, { unread: false })),
  onError: (_error, _variables, rollback, { client }) => restore(client, rollback),
});

/** Remove the sandbox from the Sandboxes page at once (optimistic); its sessions go to Archived. */
export const deleteSandboxMutation = (api: SandApi): MutationOptions<void, Error, string, Rollback> => ({
  mutationKey: ["delete-sandbox"],
  mutationFn: (id) => api.deleteSandbox(id),
  onMutate: async (id, { client }) => {
    await client.cancelQueries({ queryKey: queryKeys.sandboxes() });
    const before = client.getQueryData<SandboxOverview>(queryKeys.sandboxes());
    if (!before) return [];
    client.setQueryData<SandboxOverview>(queryKeys.sandboxes(), { ...before, sandboxes: before.sandboxes.filter((s) => s.id !== id) });
    return [[queryKeys.sandboxes(), before]];
  },
  onError: (_error, _variables, rollback, { client }) => restore(client, rollback),
  onSettled: (_data, _error, _variables, _rollback, { client }) => Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.sandboxes() }),
    client.invalidateQueries({ queryKey: queryKeys.sessionLists() }),
  ]),
});

/** Start (or repair) or stop a cloud sandbox. Not optimistic: the state that the cloud reports comes with the list. */
export const sandboxCommandMutation = (api: SandApi): MutationOptions<void, Error, { id: string; action: "start" | "stop" }, void> => ({
  mutationKey: ["sandbox-command"],
  mutationFn: ({ id, action }) => (action === "start" ? api.startSandbox(id) : api.stopSandbox(id)),
  onSettled: (_data, _error, { id }, _result, { client }) => Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.sandboxes() }),
    client.invalidateQueries({ queryKey: queryKeys.activity(id) }),
    client.invalidateQueries({ queryKey: queryKeys.sessionLists() }),
  ]),
});

export const startFreshMutation = (api: SandApi): MutationOptions<{ sessionId: string }, Error, SandboxInfo, void> => ({
  mutationKey: ["start-fresh"],
  mutationFn: (sandbox) => api.startFresh(sandbox),
  onSettled: (_data, _error, _variables, _result, { client }) => Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.sandboxes() }),
    client.invalidateQueries({ queryKey: queryKeys.sessionLists() }),
  ]),
});

export const createSandboxMutation = (api: SandApi): MutationOptions<void, Error, { name: string; harness?: string }, void> => ({
  mutationKey: ["create-sandbox"],
  mutationFn: (input) => api.createSandbox(input),
  onSettled: (_data, _error, _variables, _result, { client }) => client.invalidateQueries({ queryKey: queryKeys.sandboxes() }),
});

/** A command on a session. The stream and the list stream bring its result; the lists load again. */
export type SessionCommand = { action: "interrupt" } | { action: "pause" } | { action: "resume" } | { action: "move"; backend: string };

export const sessionCommandMutation = (api: SandApi): MutationOptions<void, Error, { id: string } & SessionCommand, void> => ({
  mutationKey: ["session-command"],
  mutationFn: (command) => {
    switch (command.action) {
      case "interrupt": return api.interrupt(command.id);
      case "pause": return api.pause(command.id);
      case "resume": return api.resume(command.id);
      case "move": return api.move(command.id, command.backend);
    }
  },
  onSettled: (_data, _error, _variables, _result, { client }) => Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.sessionLists() }),
    client.invalidateQueries({ queryKey: queryKeys.sandboxes() }),
  ]),
});

/** Start the chat bridge of a session again. */
export const startBridgeMutation = (api: SandApi): MutationOptions<BridgeStart, Error, string, void> => ({
  mutationKey: ["start-bridge"],
  mutationFn: (id) => api.startBridge(id),
  onSettled: (_data, _error, _variables, _result, { client }) => client.invalidateQueries({ queryKey: queryKeys.sessionLists() }),
});

/** A new session: the lists and the sandboxes load again. */
export const createSessionMutation = (api: SandApi): MutationOptions<{ id: string; bridge?: BridgeStart }, Error, NewSessionInput, void> => ({
  mutationKey: ["create-session"],
  mutationFn: (input) => api.createSession(input),
  onSettled: (_data, _error, _variables, _result, { client }) => Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.sessionLists() }),
    client.invalidateQueries({ queryKey: queryKeys.sandboxes() }),
  ]),
});

/** Remove a computer at once (optimistic); the computers and the backends load again. */
export const revokeComputerMutation = (api: SandApi): MutationOptions<void, Error, string, Rollback> => ({
  mutationKey: ["revoke-computer"],
  mutationFn: (id) => api.revokeComputer(id),
  onMutate: async (id, { client }) => {
    await client.cancelQueries({ queryKey: queryKeys.computers() });
    const before = client.getQueryData<{ available: boolean; computers: Computer[] }>(queryKeys.computers());
    if (!before) return [];
    client.setQueryData(queryKeys.computers(), { ...before, computers: before.computers.filter((c) => c.id !== id) });
    return [[queryKeys.computers(), before]];
  },
  onError: (_error, _variables, rollback, { client }) => restore(client, rollback),
  onSettled: (_data, _error, _variables, _result, { client }) => Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.computers() }),
    client.invalidateQueries({ queryKey: queryKeys.backends() }),
  ]),
});

/** Grant a service: the list loads again. */
export const grantServiceMutation = (api: SandApi): MutationOptions<ServiceGrant, Error, string, void> => ({
  mutationKey: ["grant-service"],
  mutationFn: (appId) => api.grantService(appId),
  onSettled: (_data, _error, _variables, _result, { client }) => client.invalidateQueries({ queryKey: queryKeys.services() }),
});

/** Revoke a service: the grant shows as revoked at once (optimistic); the list loads again. */
export const revokeServiceMutation = (api: SandApi): MutationOptions<void, Error, string, Rollback> => ({
  mutationKey: ["revoke-service"],
  mutationFn: (appId) => api.revokeService(appId),
  onMutate: async (appId, { client }) => {
    await client.cancelQueries({ queryKey: queryKeys.services() });
    const before = client.getQueryData<ServiceList>(queryKeys.services());
    if (!before) return [];
    const now = new Date().toISOString();
    const revoke = (grant: ServiceGrant | null | undefined) => (grant && !grant.revokedAt ? { ...grant, revokedAt: now } : grant);
    client.setQueryData<ServiceList>(queryKeys.services(), {
      services: before.services.map((s) => (s.appId === appId ? { ...s, grant: revoke(s.grant) ?? null } : s)),
      unlisted: before.unlisted.map((u) => (u.appId === appId ? { ...u, grant: revoke(u.grant)! } : u)),
    });
    return [[queryKeys.services(), before]];
  },
  onError: (_error, _variables, rollback, { client }) => restore(client, rollback),
  onSettled: (_data, _error, _variables, _result, { client }) => client.invalidateQueries({ queryKey: queryKeys.services() }),
});

/** Change a user of the control plane: the answer goes into the cached list. */
export const putUserMutation = (api: SandApi): MutationOptions<AdminUser, Error, { objectId: string; email: string; enabled: boolean }, void> => ({
  mutationKey: ["put-user"],
  mutationFn: ({ objectId, email, enabled }) => api.putUser(objectId, { email, enabled }),
  onSuccess: (user, _variables, _result, { client }) => {
    client.setQueryData<AdminUser[]>(queryKeys.users(), (list) => {
      if (!list) return list;
      return [...list.filter((u) => u.objectId !== user.objectId), user].sort((a, b) => a.objectId.localeCompare(b.objectId));
    });
  },
  onSettled: (_data, _error, _variables, _result, { client }) => client.invalidateQueries({ queryKey: queryKeys.users() }),
});

/** Change or remove the Teams notifications: the answer is the new settings. */
export const putTeamsNotifyMutation = (api: SandApi): MutationOptions<TeamsNotifySettings, Error, { url?: string; events?: NotifyEvent[]; text?: boolean }, void> => ({
  mutationKey: ["put-teams-notify"],
  mutationFn: (input) => api.putTeamsNotify(input),
  onSuccess: (settings, _variables, _result, { client }) => client.setQueryData(queryKeys.notify(), settings),
});

export const deleteTeamsNotifyMutation = (api: SandApi): MutationOptions<TeamsNotifySettings, Error, void, void> => ({
  mutationKey: ["delete-teams-notify"],
  mutationFn: () => api.deleteTeamsNotify(),
  onSuccess: (settings, _variables, _result, { client }) => client.setQueryData(queryKeys.notify(), settings),
});

export const testTeamsNotifyMutation = (api: SandApi): MutationOptions<{ status: number }, Error, void, void> => ({
  mutationKey: ["test-teams-notify"],
  mutationFn: () => api.testTeamsNotify(),
});

/** Start a sign-in at a provider. The answer (a device code) is not cached and not persisted. */
export const startLoginMutation = (api: SandApi): MutationOptions<StartedLogin, Error, string, void> => ({
  mutationKey: ["start-login"],
  mutationFn: (provider) => api.startLogin(provider),
});

/** One check of a sign-in at a provider: "ok" when the person completed it. */
export const pollLoginMutation = (api: SandApi): MutationOptions<"ok" | "pending", Error, { provider: string; ticket: string }, void> => ({
  mutationKey: ["poll-login"],
  mutationFn: ({ provider, ticket }) => api.pollLogin(provider, ticket),
});

/** A sign-in that ended: the logins and the account load again. */
export function loginDone(client: QueryClient): Promise<unknown> {
  return Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.logins() }),
    client.invalidateQueries({ queryKey: queryKeys.account() }),
  ]);
}

/** A download link of the CLI: a ticket, thus a mutation (never cached, never persisted). */
export const downloadMutation = (api: SandApi): MutationOptions<ReleaseDownload, Error, string, void> => ({
  mutationKey: ["download"],
  mutationFn: (target) => api.getDownload(target),
});

/** Change the cached snapshot of a session; returns the old value. */
async function changeSession(client: QueryClient, id: string, change: (cached: CachedSession) => CachedSession): Promise<Rollback> {
  const key = queryKeys.session(id);
  await client.cancelQueries({ queryKey: key });
  const before = client.getQueryData<CachedSession | null>(key);
  if (!before) return [];
  const next = change(before);
  if (next === before) return [];
  client.setQueryData(key, next);
  return [[key, before]];
}

/**
 * The chat commands of a session as mutations, and the stream that writes into the cache. The views of
 * @sand/ui-session take it as their `SessionChatApi`. Optimistic where safe: an answered request and a cancelled
 * queued prompt leave the cached snapshot at once; the stream confirms them.
 */
export function sessionChatApi(api: SandApi, client: QueryClient): SessionChatApi {
  const answer = (): MutationOptions<void, Error, { id: string; requestId: string; decision: RequestDecision }, Rollback> => ({
    mutationKey: ["answer-request"],
    mutationFn: ({ id, requestId, decision }) => api.answerRequest(id, requestId, decision),
    onMutate: ({ id, requestId }) => changeSession(client, id, (c) => c.snapshot.requests.some((r) => r.id === requestId)
      ? { ...c, snapshot: { ...c.snapshot, requests: c.snapshot.requests.filter((r) => r.id !== requestId) } }
      : c),
    onError: (_error, _variables, rollback) => restore(client, rollback),
  });
  const cancel = (): MutationOptions<void, Error, { id: string; promptId: string }, Rollback> => ({
    mutationKey: ["cancel-prompt"],
    mutationFn: ({ id, promptId }) => api.cancelPrompt(id, promptId),
    onMutate: ({ id, promptId }) => changeSession(client, id, (c) => c.snapshot.queue.some((p) => p.id === promptId)
      ? { ...c, snapshot: { ...c.snapshot, queue: c.snapshot.queue.filter((p) => p.id !== promptId) } }
      : c),
    onError: (_error, _variables, rollback) => restore(client, rollback),
  });
  /** A command whose result comes with the stream: no cache change. */
  const command = <T>(key: string, run: (variables: T) => Promise<void>): MutationOptions<void, Error, T, void> => ({ mutationKey: [key], mutationFn: run });
  return {
    subscribe: (id: string, after: number, onEvent: (event: StreamEvent) => void) => api.subscribe(id, after, (event) => {
      onEvent(event);
      writeStreamEvent(client, id, event);
    }),
    markRead: (id) => runMutation(client, markReadMutation(api), id),
    sendPrompt: (id, text, intent) => runMutation(client, command<{ id: string; text: string; intent: "queue" | "steer" }>("send-prompt", (v) => api.sendPrompt(v.id, v.text, v.intent)), { id, text, intent }),
    cancelPrompt: (id, promptId) => runMutation(client, cancel(), { id, promptId }),
    configure: (id, settings) => runMutation(client, command<{ id: string; model: string }>("configure", (v) => api.configure(v.id, { model: v.model })), { id, model: settings.model }),
    setApprovalMode: (id, approvalMode) => runMutation(client, command<{ id: string; approvalMode: ApprovalMode }>("approval-mode", (v) => api.setApprovalMode(v.id, v.approvalMode)), { id, approvalMode }),
    retryPrompt: (id, promptId, model) => runMutation(client, command<{ id: string; promptId: string; model?: string }>("retry-prompt", (v) => api.retryPrompt(v.id, v.promptId, v.model)), { id, promptId, ...(model ? { model } : {}) }),
    answerRequest: (id, requestId, decision) => runMutation(client, answer(), { id, requestId, decision }),
  };
}
