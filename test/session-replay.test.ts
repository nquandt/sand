/**
 * Replay of the recorded fixtures through the client API and the bridge path (docs/ui-plan.md, phase 1, step 6).
 * The prompts, steers, answers, and interrupts of a recording go through the client API, as a person sends them.
 * The adapter events go through a fake bridge. A restart line starts a new bridge with the spool of the old one.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { join } from "node:path";
import type { AdapterEvent } from "../src/contract/session.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { Transcript } from "../src/control/sessions/reducer.ts";
import { SqliteStore } from "../src/control/store.ts";
import { FakeBridge } from "./fake-bridge.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";

type Line =
  | { kind: "event"; promptId: string | null; event: AdapterEvent }
  | { kind: "prompt"; promptId: string; text: string; intent?: "queue" | "steer" }
  | { kind: "answer"; requestId: string; decision: unknown }
  | { kind: "interrupt" }
  | { kind: "restart" };

let token: string;
let verifier: EntraVerifier;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  verifier = new EntraVerifier(
    { tenantId: TENANT, clientId: CLIENT, scope: "sand.use" },
    createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] }),
  );
  token = await new SignJWT({ oid: ALICE, tid: TENANT, scp: "sand.use", preferred_username: "alice@test" })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);
});

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await Bun.sleep(2);
  }
}

const bridges: FakeBridge[] = [];
afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.disconnect();
});

const FIXTURES: [string, string, string][] = [
  ["omp-rpc-ui.jsonl", "omp", "Blue"],
  ["claude-sdk.jsonl", "claude", "BANANA"],
  ["claude-cli.jsonl", "claude", "BANANA"],
];

describe("replay of the recorded sessions", () => {
  for (const [file, harness, word] of FIXTURES) {
    test(file, async () => {
      const lines = (await Bun.file(join(import.meta.dir, "fixtures", "sessions", file)).text())
        .split("\n")
        .filter(Boolean)
        .map((text) => JSON.parse(text) as Line);
      const store = new SqliteStore();
      const sessions = await sqliteSessionStore();
      const service = new ControlPlane({
        store,
        sessions,
        allowedUsers: new Set([ALICE]),
        verifier,
        sealer: await AesSealer.fromBase64(AesSealer.newKey()),
        providers: [],
      });
      const call = async (method: string, path: string, body?: unknown) => {
        const response = await service.fetch(
          new Request(`http://control.test${path}`, {
            method,
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        );
        return { status: response.status, body: (await response.json()) as any };
      };

      const created = await call("POST", "/v1/sessions", { harness, backend: "docker", title: file });
      const id = created.body.session.id as string;
      await sessions.setRuntime(id, { currentSandboxId: "sbx-replay" });
      await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
      const sandboxToken = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
      await store.putSandboxToken({ hash: await hashToken(sandboxToken), userId: ALICE, sandboxId: "sbx-replay", parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });

      let bridge = new FakeBridge(service.fetch, id, sandboxToken, undefined, ["steer", "interrupt", "permission_requests"]);
      bridge.manual = true;
      bridges.push(bridge);
      await bridge.connect();

      /** The recorded prompt ID gives the prompt ID of the control plane. */
      const prompts = new Map<string, string>();
      const mapPrompt = (recorded: string | null | undefined) => (recorded ? (prompts.get(recorded) ?? recorded) : undefined);
      let sentEvents = 0;
      let turns = 0;
      let deltas = 0;
      let userMessages = 0;

      for (const line of lines) {
        switch (line.kind) {
          case "prompt": {
            const sent = await call("POST", `/v1/sessions/${id}/prompts`, {
              clientRequestId: `replay-${line.promptId}`,
              content: line.text,
              intent: line.intent ?? "queue",
            });
            expect(sent.status).toBe(202);
            prompts.set(line.promptId, sent.body.prompt.id);
            break;
          }
          case "event": {
            const event = structuredClone(line.event);
            if (event.type === "turn.started") {
              turns += 1;
              if (event.promptId) event.promptId = mapPrompt(event.promptId);
              // A queued prompt starts when the session is idle. The recorded turn can only start after that.
              const promptId = mapPrompt(line.promptId);
              if (promptId && event.origin === "prompt") {
                await until(async () => (await sessions.processingPrompt(id))?.id === promptId || !(await sessions.queue(id)).some((p) => p.id === promptId), `the start of ${line.promptId}`);
              }
            }
            if (event.type === "item.upsert" && event.item.kind === "user_message" && event.item.promptId) {
              event.item.promptId = mapPrompt(event.item.promptId);
            }
            if (event.type === "item.text.delta") deltas += 1;
            if (event.type === "item.upsert" && event.item.kind === "user_message" && event.item.promptId) userMessages += 1;
            await bridge.emit([event], mapPrompt(line.promptId));
            sentEvents += 1;
            break;
          }
          case "answer": {
            await until(async () => (await sessions.openRequests(id)).some((r) => r.request.id === line.requestId), `the request ${line.requestId}`);
            const answered = await call("POST", `/v1/sessions/${id}/requests/${line.requestId}`, { clientRequestId: `answer-${line.requestId}`, resolution: line.decision });
            expect(answered.status).toBe(200);
            expect(answered.body.delivered).toBe(true);
            break;
          }
          case "interrupt": {
            const interrupted = await call("POST", `/v1/sessions/${id}/interrupt`, { clientRequestId: `interrupt-${crypto.randomUUID()}` });
            expect(interrupted.status).toBe(200);
            await until(() => bridge.commands.some((c) => c.type === "turn.interrupt"), "the interrupt at the bridge");
            break;
          }
          case "restart": {
            await bridge.idle();
            bridge.disconnect();
            bridge = FakeBridge.restart(bridge, service.fetch, sandboxToken);
            bridges.push(bridge);
            await bridge.connect();
            break;
          }
        }
      }
      await bridge.idle();
      await until(async () => (await sessions.processingPrompt(id)) === null, "the end of the last turn");

      const snapshot = (await call("GET", `/v1/sessions/${id}`)).body;
      expect(snapshot.queue).toEqual([]);
      expect(snapshot.requests).toEqual([]);
      expect(["idle", "failed"]).toContain(snapshot.session.status);
      expect(snapshot.session.attention).not.toBe("approval");
      expect(bridge.spool).toEqual([]);

      const events = await sessions.eventsAfter(id, 0, 100_000);
      expect(events.filter((e) => e.type === "turn.started").length).toBe(turns);
      // Each recorded event is in the log once, except the text deltas (the bridge sends drafts, not deltas).
      // No command failed, thus the bridge made no other event than `bridge.connected`.
      const fromBridge = events.filter((e) => e.actor === "bridge" && e.type !== "bridge.connected");
      // The store also drops the user messages of the adapter: the control plane wrote them when the prompts started.
      expect(userMessages).toBeGreaterThan(0);
      expect(fromBridge.length).toBe(sentEvents - deltas - userMessages);
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));

      // The items of the store are the items that a client makes from the log.
      const transcript = new Transcript();
      for (const event of events) transcript.apply(event);
      const items = (await call("GET", `/v1/sessions/${id}/items?limit=2000`)).body.items.map((entry: any) => entry.item);
      expect(items).toEqual(transcript.list());
      expect(items.some((item: any) => item.kind === "tool_call")).toBe(true);
      expect(items.some((item: any) => item.kind === "todo")).toBe(true);

      // Each prompt of the recording has a user message from the control plane.
      for (const promptId of prompts.values()) expect(items.some((item: any) => item.id === `u_${promptId}`)).toBe(true);
      expect(items.filter((item: any) => item.kind === "user_message").length).toBe(prompts.size);

      // A steer of the recording went into the turn in progress (prompt.steer), not into the queue.
      const steers = lines.filter((line) => line.kind === "prompt" && line.intent === "steer").length;
      expect(steers).toBeGreaterThan(0);
      expect(events.filter((e) => e.type === "prompt.started" && (e.data as any).intent === "steer").length).toBe(steers);
      expect(bridge.commands.concat(...bridges.map((b) => b.commands)).some((c) => c.type === "prompt.steer")).toBe(true);
      expect(turns).toBeGreaterThanOrEqual(4);

      const hits = (await call("GET", `/v1/search?q=${word}`)).body.hits;
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((hit: any) => hit.sessionId === id)).toBe(true);
    });
  }
});
