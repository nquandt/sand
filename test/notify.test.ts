import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { EntraVerifier } from "../src/control/identity.ts";
import { TeamsNotifications, renderTeamsCard } from "../src/control/notify.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";

const OWNER = "aaaaaaaa-0000-0000-0000-000000000001";
const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const sessionsToClose: SessionStore[] = [];
afterAll(async () => {
  for (const sessions of sessionsToClose) await sessions.db.close();
});

test("Teams cards stay under 28 KB, omit shared question text, and never expose permission arguments", () => {
  const webhook = "https://workflows.logic.azure.com/workflows/secret?sig=not-for-the-card";
  const base = {
    kind: "needs_input" as const, sandboxName: "build", sessionTitle: "Migration", sessionId: "ses_123",
    text: "Which database should the migration target?", link: "https://sand.example.test/s/ses_123",
    at: "2026-12-12T10:00:00.000Z",
  };
  const card = renderTeamsCard({ ...base, textEnabled: true });
  expect(new TextEncoder().encode(card).byteLength).toBeLessThanOrEqual(28 * 1024);
  expect(card).toContain("application/vnd.microsoft.card.adaptive");
  expect(card).toContain("Answer in Sand");
  expect(card).not.toContain(webhook);

  const shared = renderTeamsCard({ ...base, textEnabled: false });
  expect(shared).not.toContain(base.text);
  expect(shared).not.toContain(base.sessionTitle);

  const permission = renderTeamsCard({
    ...base, kind: "permission", text: "--env API_KEY=secret-argument", toolName: "shell", textEnabled: true,
  });
  expect(permission).toContain("Tool: shell");
  expect(permission).not.toContain("secret-argument");
  expect(permission).not.toContain("--env");
});

test("notification API seals webhook URLs and returns only presence and host", async () => {
  const store = new SqliteStore();
  const sealer = await AesSealer.fromBase64(AesSealer.newKey());
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "notify-test", alg: "RS256" };
  const verifier = new EntraVerifier(
    { tenantId: TENANT, clientId: CLIENT, scope: "sand.use" },
    createLocalJWKSet({ keys: [jwk] }),
  );
  const service = new ControlPlane({ store, verifier, allowedUsers: new Set([OWNER]), sealer, providers: [], notifyHosts: ["example.test"] });
  const token = await new SignJWT({ oid: OWNER, tid: TENANT, scp: "sand.use", preferred_username: "owner" })
    .setProtectedHeader({ alg: "RS256", kid: "notify-test" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);
  const secretUrl = "https://hooks.example.test/workflows/receive?sig=unique-webhook-signature";
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await service.fetch(new Request(`https://sand.example.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  try {
    const set = await call("PUT", "/v1/notify/teams", { url: secretUrl });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ configured: true, url: "set", host: "hooks.example.test" });
    expect(JSON.stringify(set.body)).not.toContain(secretUrl);
    expect(JSON.stringify(set.body)).not.toContain("unique-webhook-signature");
    const credential = await store.getCredential(OWNER, "notify:teams");
    expect(credential).not.toBeNull();
    expect(credential!.sealed).not.toContain("hooks.example.test");

    const read = await call("GET", "/v1/notify");
    expect(read.status).toBe(200);
    expect(read.body.url).toBe("set");
    expect(JSON.stringify(read.body)).not.toContain("unique-webhook-signature");
    const audits = await store.listAudit(10);
    expect(JSON.stringify(audits)).not.toContain("unique-webhook-signature");

    const removed = await call("DELETE", "/v1/notify/teams");
    expect(removed.body.url).toBe("not set");
  } finally {
    await store.close();
  }
});

test("outbox retries 429 with Retry-After, resumes after restart, deduplicates, and stops on 400", async () => {
  const folder = mkdtempSync(join(tmpdir(), "sand-notify-"));
  const dbPath = join(folder, "control.sqlite");
  let store = new SqliteStore(dbPath);
  const sessions = await sqliteSessionStore();
  sessionsToClose.push(sessions);
  const sealer = await AesSealer.fromBase64(AesSealer.newKey());
  let clock = Date.now();
  const posts: string[] = [];
  const statuses = [429, 204, 400];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      posts.push(await request.text());
      const status = statuses.shift() ?? 204;
      return new Response(null, { status, headers: status === 429 ? { "retry-after": "30" } : undefined });
    },
  });
  const webhookUrl = "https://127.0.0.1/workflows/receive?sig=fake-test-signature";
  const notify = () => new TeamsNotifications({
    store,
    sealer,
    allowedHosts: ["127.0.0.1"],
    delaySeconds: 120,
    publicUrl: () => "https://sand.example.test",
    now: () => new Date(clock),
    fetch: (input, init) => {
      const external = new URL(String(input));
      return fetch(new URL(`${external.pathname}${external.search}`, server.url), init);
    },
  });
  const makeQuestion = async (title: string, id: string, questionText: string) => {
    const session = await sessions.createSession({
      ownerUserId: OWNER, tenantId: TENANT, title, harness: "omp", backend: "docker", mode: "chat", source: "bridge", status: "idle",
    });
    const receipt = await sessions.queuePrompt(session.id, { clientRequestId: `client-${id}`, content: "prompt", intent: "queue", author: OWNER });
    await sessions.startNextPrompt(session.id);
    await sessions.append(session.id, [{
      type: "request.opened", actor: "bridge", promptId: receipt.prompt.id,
      data: {
        type: "request.opened",
        request: { id, kind: "question", title: "Select a database", questions: [{ id: "database", text: questionText, options: ["sqlite", "postgres"], multiSelect: false }] },
      },
    }]);
    const open = (await sessions.openRequests(session.id))[0]!;
    return { sessionId: session.id, requestId: id, createdAt: open.createdAt };
  };

  try {
    await notify().set(OWNER, { url: webhookUrl });
    const first = await makeQuestion("Migration", "request-one", "Question text must not be audited");
    clock = Date.parse(first.createdAt) + 120_000;
    let sender = notify();
    await sender.sweep(sessions);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("Question text must not be audited");

    await store.close();
    store = new SqliteStore(dbPath);
    sender = notify();
    clock += 29_000;
    await sender.sweep(sessions);
    expect(posts).toHaveLength(1);
    clock += 1_000;
    await sender.sweep(sessions);
    expect(posts).toHaveLength(2);
    await sender.sweep(sessions);
    expect(posts).toHaveLength(2);

    const second = await makeQuestion("Permission", "request-two", "Do not repeat a 400 response");
    clock = Math.max(clock, Date.parse(second.createdAt) + 120_000);
    await sender.sweep(sessions);
    expect(posts).toHaveLength(3);
    await sender.sweep(sessions);
    expect(posts).toHaveLength(3);

    const audits = await store.listAudit(20);
    const sendAudits = audits.filter((entry) => entry.action === "notify.send");
    expect(sendAudits.length).toBe(3);
    expect(JSON.stringify(sendAudits)).not.toContain("fake-test-signature");
    expect(JSON.stringify(sendAudits)).not.toContain("Question text must not be audited");
  } finally {
    server.stop(true);
    await store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
