// The stream into the query cache, and the optimistic mutations, with a real QueryClient and a fake API.
import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { SandApi } from "@sand/client-core/api.ts";
import type { SessionSummary, StreamEvent } from "@sand/client-core/types.ts";
import { queryKeys } from "../src/lib/query-keys.ts";
import { writeStreamEvent } from "../src/lib/queries.ts";
import { archiveSessionMutation, markReadMutation, runMutation, sessionChatApi } from "../src/lib/mutations.ts";
import type { CachedSession } from "../src/lib/transcript-cache.ts";
import { message, snapshot, summary, upsert } from "./fixtures-data.ts";

/** A client with no retry and no garbage collection timer: no timers outlive a test. */
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });

function seeded(): QueryClient {
  const client = newClient();
  client.setQueryData<CachedSession>(queryKeys.session("s1"), { snapshot: snapshot("s1", [message("a", "1")], 1), load: "page:1" });
  client.setQueryData<SessionSummary[]>(queryKeys.sessions(), [summary("s1"), summary("s2")]);
  client.setQueryData<SessionSummary[]>(queryKeys.sessions({ archived: true }), [summary("s1"), summary("s3", { status: "archived" })]);
  client.setQueryData<SessionSummary[]>(queryKeys.sessions({ backend: "docker" }), [summary("s2")]);
  return client;
}

const cachedSession = (client: QueryClient, id = "s1") => client.getQueryData<CachedSession>(queryKeys.session(id))!;
const list = (client: QueryClient, filter = {}) => client.getQueryData<SessionSummary[]>(queryKeys.sessions(filter))!;

test("a stream event goes into the cached transcript after its cursor; a repeat changes nothing", () => {
  const client = seeded();
  writeStreamEvent(client, "s1", upsert(2, message("b", "2")));
  const after = cachedSession(client);
  expect(after.snapshot.items.map((i) => i.id)).toEqual(["a", "b"]);
  expect(after.snapshot.lastSeq).toBe(2);
  expect(after.load).toBe("page:1");
  writeStreamEvent(client, "s1", upsert(2, message("b", "repeat")));
  expect(cachedSession(client)).toBe(after);
});

test("a status from the stream changes the row in each cached list that has the session", () => {
  const client = seeded();
  const docker = list(client, { backend: "docker" });
  writeStreamEvent(client, "s1", { type: "status", status: "running", attention: "none" });
  expect(cachedSession(client).snapshot.session.status).toBe("running");
  expect(list(client).find((s) => s.id === "s1")!.status).toBe("running");
  expect(list(client, { archived: true }).find((s) => s.id === "s1")!.status).toBe("running");
  expect(list(client, { backend: "docker" })).toBe(docker);
});

test("drafts and resync frames do not go into the cache", () => {
  const client = seeded();
  const before = cachedSession(client);
  writeStreamEvent(client, "s1", { type: "draft", itemId: "a", kind: "assistant_message", text: "partial" });
  writeStreamEvent(client, "s1", { type: "resync" });
  expect(cachedSession(client)).toBe(before);
});

test("an event of a session with no cached snapshot changes only the lists", () => {
  const client = seeded();
  writeStreamEvent(client, "s2", { seq: 5, type: "session.changed", status: "paused", attention: "none" });
  expect(client.getQueryData(queryKeys.session("s2"))).toBeUndefined();
  expect(list(client).find((s) => s.id === "s2")!.status).toBe("paused");
});

test("the chat API passes each event to the view and into the cache", () => {
  const client = seeded();
  let emit: (event: StreamEvent) => void = () => {};
  let after = -1;
  const api = { subscribe: (_id: string, cursor: number, onEvent: (event: StreamEvent) => void) => { after = cursor; emit = onEvent; return () => {}; } } as unknown as SandApi;
  const seen: StreamEvent[] = [];
  const stop = sessionChatApi(api, client).subscribe("s1", cachedSession(client).snapshot.lastSeq, (event) => seen.push(event));
  expect(after).toBe(1);
  emit(upsert(2, message("b", "2")));
  expect(seen).toHaveLength(1);
  expect(cachedSession(client).snapshot.items.map((i) => i.id)).toEqual(["a", "b"]);
  stop();
});

/** A promise that the test settles: the order of the steps is fixed, no timer. */
function gate<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("an archive takes the row out of the active lists at once and marks it in the archived list", async () => {
  const client = seeded();
  const call = gate();
  const called = gate();
  // The request starts after the optimistic change (onMutate), thus the test waits for the call.
  const api = { archiveSession: () => { called.resolve(); return call.promise; } } as unknown as SandApi;
  const done = runMutation(client, archiveSessionMutation(api), { id: "s1", archived: true });
  await called.promise;
  expect(list(client).map((s) => s.id)).toEqual(["s2"]);
  expect(list(client, { archived: true }).find((s) => s.id === "s1")!.status).toBe("archived");
  call.resolve();
  await done;
  expect(list(client).map((s) => s.id)).toEqual(["s2"]);
});

test("a failed archive puts the lists back", async () => {
  const client = seeded();
  const before = list(client);
  const beforeArchived = list(client, { archived: true });
  const api = { archiveSession: () => Promise.reject(new Error("no")) } as unknown as SandApi;
  await expect(runMutation(client, archiveSessionMutation(api), { id: "s1", archived: true })).rejects.toThrow("no");
  expect(list(client)).toEqual(before);
  expect(list(client, { archived: true })).toEqual(beforeArchived);
});

test("mark read clears the unread state at once, and a failure puts it back", async () => {
  const client = newClient();
  client.setQueryData<SessionSummary[]>(queryKeys.sessions(), [summary("s1", { unread: true })]);
  const ok = { markRead: () => Promise.resolve() } as unknown as SandApi;
  await runMutation(client, markReadMutation(ok), "s1");
  expect(list(client)[0]!.unread).toBe(false);

  client.setQueryData<SessionSummary[]>(queryKeys.sessions(), [summary("s1", { unread: true })]);
  const failing = { markRead: () => Promise.reject(new Error("offline")) } as unknown as SandApi;
  await expect(runMutation(client, markReadMutation(failing), "s1")).rejects.toThrow("offline");
  expect(list(client)[0]!.unread).toBe(true);
});

test("an answered request leaves the cached snapshot at once and comes back on an error", async () => {
  const client = seeded();
  writeStreamEvent(client, "s1", { seq: 2, type: "request.opened", request: { id: "r1", kind: "permission", title: "Run?" } });
  const call = gate();
  const called = gate();
  const api = { answerRequest: () => { called.resolve(); return call.promise; } } as unknown as SandApi;
  const done = sessionChatApi(api, client).answerRequest("s1", "r1", { decision: "allow" } as never);
  await called.promise;
  expect(cachedSession(client).snapshot.requests).toEqual([]);
  call.reject(new Error("closed"));
  await expect(done).rejects.toThrow("closed");
  expect(cachedSession(client).snapshot.requests.map((r) => r.id)).toEqual(["r1"]);
});
