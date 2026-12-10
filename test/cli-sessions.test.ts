/**
 * `sand sessions` against a real control plane in process (docs/ui-plan.md, phase 1, steps 8 and 9).
 * The client here does what `ControlClient` does, with the same paths, but with no network and no Entra sign-in.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { sessionsCommand, type SessionsClient } from "../src/cli/sessions.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore, type SandboxEntry } from "../src/control/store.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";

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

describe("sand sessions", () => {
  test("list, show, and search", async () => {
    const store = new SqliteStore();
    const service = new ControlPlane({ store, sessions: await sqliteSessionStore(), allowedUsers: new Set([ALICE]), verifier, sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [] });
    const get = async (path: string) => {
      const response = await service.fetch(new Request(`http://control.test${path}`, { headers: { authorization: `Bearer ${token}` } }));
      if (!response.ok) throw new Error(`${path}: ${response.status}`);
      return (await response.json()) as any;
    };
    const client: SessionsClient = {
      sessions: async (filter = {}) => (await get(`/v1/sessions?${filter.archived ? "archived=1" : ""}`)).sessions,
      session: (id) => get(`/v1/sessions/${id}`),
      sessionItems: async (id, limit = 2000) => (await get(`/v1/sessions/${id}/items?limit=${limit}`)).items.map((entry: any) => entry.item),
      searchSessions: async (query) => (await get(`/v1/search?q=${encodeURIComponent(query)}`)).hits,
    };

    // A captured session with a transcript, and a sandbox with its terminal session.
    const imported = await service.fetch(
      new Request("http://control.test/v1/sessions/import", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          harness: "omp",
          nativeSessionId: "cli-test",
          offset: 0,
          end: 100,
          title: "Fix the parser",
          events: [
            { type: "turn.started", turnId: "t1", origin: "prompt" },
            { type: "item.upsert", item: { kind: "user_message", id: "u1", text: "Fix the parser" } },
            { type: "item.upsert", item: { kind: "tool_call", id: "c1", name: "bash", status: "completed", detail: { type: "shell", command: "bun test parser" } } },
            { type: "item.upsert", item: { kind: "todo", id: "d1", entries: [{ text: "Read the grammar", status: "completed" }, { text: "Fix the tokenizer", status: "in_progress" }] } },
            { type: "item.upsert", item: { kind: "assistant_message", id: "a1", text: "The tokenizer drops the last quote. I fixed it." } },
            { type: "turn.completed", turnId: "t1", stopReason: "end" },
          ],
        }),
      }),
    );
    expect(imported.status).toBeLessThan(300);
    await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
    await store.putSandbox({
      userId: ALICE, sandboxId: "sbx-dev", name: "dev", backend: "docker", location: "pc", endpoint: null, state: "running",
      command: ["claude"], cloud: null, identity: null, credentialsOutside: false, updatedAt: new Date().toISOString(),
    } as SandboxEntry);

    const run = async (...args: string[]) => {
      const lines: string[] = [];
      const code = await sessionsCommand(client, args, {}, (line) => lines.push(line));
      return { code, text: lines.join("\n") };
    };

    const list = await run();
    expect(list.code).toBe(0);
    expect(list.text).toContain("Fix the parser");
    expect(list.text).toMatch(/dev\s+terminal\s+claude\s+docker\s+idle/);
    expect(list.text.split("\n")[0]).toMatch(/^ID\s+TITLE\s+MODE/);

    const id = (await client.sessions()).find((s) => s.title === "Fix the parser")!.id;
    const show = await run("show", id);
    expect(show.text).toContain("> Fix the parser");
    expect(show.text).toContain("[bash] completed: bun test parser");
    expect(show.text).toContain("[x] Read the grammar");
    expect(show.text).toContain("[>] Fix the tokenizer");
    expect(show.text).toContain("The tokenizer drops the last quote. I fixed it.");

    const terminal = (await client.sessions()).find((s) => s.mode === "terminal")!.id;
    expect((await run("show", terminal)).text).toContain("A terminal session has no transcript");

    const search = await run("search", "tokenizer");
    expect(search.text).toContain(id);
    expect(search.text).toContain("[tokenizer]");
    expect((await run("search", "nothing-like-this")).text).toContain("No item contains");

    const printed: string[] = [];
    await sessionsCommand(client, ["list"], { json: true }, (line) => printed.push(line));
    expect(JSON.parse(printed.join("\n")).length).toBe(2);
    await expect(run("bogus")).rejects.toThrow("list, show, and search");
  });
});
