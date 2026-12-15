import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toAzureRule } from "../src/backends/azure.ts";
import { FakeBackend } from "../src/backends/fake.ts";
import type { ChatAdapter } from "../src/bridge/adapter.ts";
import { Bridge, BridgeRefused } from "../src/bridge/bridge.ts";
import { Spool } from "../src/bridge/spool.ts";
import type { RequestRule } from "../src/contract/backend.ts";
import { EGRESS_TICKET_REPLACED } from "../src/contract/types.ts";
import { parseAgentSettings } from "../src/control/agents.ts";
import { EGRESS_GRACE_MS, EGRESS_RENEW_MS, EGRESS_REPLACED_MAX, EGRESS_TICKET_MS, egressPath, openEgressTicket, sealEgressTicket } from "../src/control/egress-ticket.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import type { Store } from "../src/control/store.ts";
import { Changes, watchCalls, watchHub } from "./changes.ts";
import { openTestStores, storeKinds, type TestStores } from "./test-db.ts";

/**
 * The egress ticket (src/control/egress-ticket.ts, docs/agent-identity.md "What the egress policy holds"): the value
 * that the egress rules of a sandbox with the credentials outside carry in place of the sandbox token. The clock of
 * the control plane is the variable `clock`: the tests move it; nothing sleeps.
 */

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

const AGENT = "00000000-0000-0000-0000-0000000000a1";
const settings = parseAgentSettings(
  JSON.stringify({
    blueprints: { dev: "00000000-0000-0000-0000-0000000000b1" },
    identities: [{ name: "agent-demo-dev", blueprint: "dev", clientId: AGENT, users: ["*"], local: true }],
  }),
);

/**
 * A fake Azure backend with egress rules; it counts the rule changes. `applied`: the rules that its egress sends now.
 * With `lag`, a new policy is accepted (`rules`) but its egress keeps the one before until `apply()`: the propagation
 * of Azure, ended by the test.
 */
class RulesBackend extends FakeBackend {
  ruleCalls = 0;
  lag = false;
  readonly applied = new Map<string, RequestRule[]>();
  /**
   * Runs after the egress sends the new policy and before `setRules` returns: on Azure the call waits until the rules
   * take effect, thus the egress can send the new ticket before the control plane has the answer.
   */
  inEffect: ((ref: string) => Promise<void>) | null = null;
  /** The next `setRules` fails after the egress sends the new policy (a timeout of the wait for the effect). */
  failNext = false;
  constructor() {
    super({ kind: "azure", requestRules: true });
    const rules = this.requestRules!;
    const setRules = rules.setRules.bind(rules);
    rules.setRules = async (placement, list) => {
      this.ruleCalls += 1;
      await setRules(placement, list);
      if (!this.lag) this.applied.set(placement.ref, structuredClone(list));
      const hook = this.inEffect;
      this.inEffect = null;
      if (hook) await hook(placement.ref);
      if (this.failNext) {
        this.failNext = false;
        throw new Error("the rules did not take effect in time");
      }
    };
  }

  /** The egress sends the last accepted policy of each sandbox from now. */
  apply(): void {
    for (const [ref, list] of this.rules) this.applied.set(ref, structuredClone(list));
  }
}

const START = Date.parse("2026-12-11T08:00:00.000Z");
const HOUR = 60 * 60 * 1000;

let clock: number;
let cloud: RulesBackend;
let store: Store;
let opened: TestStores;
let sealer: AesSealer;
let service: ControlPlane;
let forwarded: string[];

for (const kind of storeKinds) describe(`egress ticket: ${kind}`, () => {
  beforeEach(async () => {
    clock = START;
    cloud = new RulesBackend();
    opened = await openTestStores(kind, { reset: true });
    store = opened.store;
    sealer = await AesSealer.fromBase64(AesSealer.newKey());
    forwarded = [];
    service = new ControlPlane({
      store,
      verifier,
      allowedUsers: new Set(["id-alice", "id-bob"]),
      sealer,
      providers: [],
      cloud,
      cloudImage: "sand-base",
      cloudLocation: "testregion",
      plainRules: true,
      publicUrl: "http://control.test",
      now: () => new Date(clock),
      agents: {
        settings,
        tenantId: "00000000-0000-0000-0000-000000000001",
        tokens: { token: async (identity, resource) => ({ accessToken: `real:${identity.clientId}:${resource}`, expiresOn: 1_900_000_000 }) },
      },
      forwardFetch: (async (input: Parameters<typeof fetch>[0]) => {
        forwarded.push(String(input));
        return Response.json({ value: [] });
      }) as typeof fetch,
    } as ConstructorParameters<typeof ControlPlane>[0]);
  });

  async function api(token: string, method: string, path: string, body?: unknown) {
    const answer = await service.fetch(
      new Request(`http://control.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: answer.status, body: (await answer.json().catch(() => null)) as any };
  }

  /** A cloud sandbox with the identity and its rules: its ID and the ticket in its rules. */
  async function sandbox(name = "tk"): Promise<{ id: string; ticket: string }> {
    const made = await api("alice", "POST", "/v1/sandboxes", { name, identity: "agent-demo-dev" });
    expect(made.status).toBe(201);
    const id = made.body.sandbox.sandboxId as string;
    expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("set");
    return { id, ticket: await ticketOf(id) };
  }

  const entryOf = async (id: string) => (await store.getSandbox("id-alice", id))!;

  /** The ticket in the rules of a sandbox now: the same value in each rule. */
  async function ticketOf(id: string): Promise<string> {
    const rules = cloud.rules.get((await entryOf(id)).cloud!.ref) ?? [];
    const values = new Set(rules.map((rule) => rule.headers.authorization?.replace(/^Bearer /, "") ?? rule.headers["x-identity-header"]));
    expect(values.size).toBe(1);
    return [...values][0]!;
  }

  /** The authentication of a request with a bearer: the caller, or the status and message of the refusal. */
  async function authAs(ticket: string, method: string, path: string) {
    try {
      return await (service as any).authenticate(new Request(`http://control.test${path}`, { method, headers: { authorization: `Bearer ${ticket}` } }));
    } catch (error: any) {
      return { status: error.status as number, message: String(error.message) };
    }
  }

  /** A call on a path of the rules (the bridge program): 401 if the service refuses the credential, else 200. */
  async function egress(token: string): Promise<number> {
    const answer = await service.fetch(new Request("http://control.test/bridge/v1/program", { headers: { authorization: `Bearer ${token}` } }));
    return answer.status === 401 ? 401 : 200;
  }

  const RULE_PATHS: [string, string][] = [
    ["POST", "/gateway/anthropic/v1/messages"],
    ["GET", "/git/github.com/org/repo.git/info/refs"],
    ["GET", "/bridge/v1/program"],
    ["POST", "/relay/planner/mcp"],
    ["POST", "/docker/v1/connect"],
    ["GET", "/azure/forward"],
    ["GET", "/azure/forward/subscriptions"],
    ["GET", "/feeds/forward"],
  ];

  describe("the ticket in the rules", () => {
    test("the rules hold a ticket of 8 hours for this sandbox, placement and rules; no sandbox token", async () => {
      const { id, ticket } = await sandbox();
      expect(ticket).toStartWith("sbe_");
      const entry = await entryOf(id);
      const facts = (await openEgressTicket(sealer, ticket))!;
      expect(facts).toEqual({
        u: "id-alice",
        s: id,
        r: entry.cloud!.ref,
        g: entry.cloud!.generation,
        h: entry.rules!.shape,
        t: entry.rules!.hash,
        p: "egress",
        x: START + EGRESS_TICKET_MS,
      });
      expect(entry.rules!.expiresAt).toBe(new Date(START + EGRESS_TICKET_MS).toISOString());
      // The policy JSON of Azure: no sandbox token. (The relay master secret: test/docker-relay.test.ts.)
      const policy = JSON.stringify((cloud.rules.get(entry.cloud!.ref) ?? []).map((rule, index) => toAzureRule(rule, index)));
      expect(policy).toContain("sbe_");
      expect(policy).not.toContain("sbt_");
    });

    test("the ticket is accepted on each path of the rules, as the sandbox caller of the bearer", async () => {
      const { id, ticket } = await sandbox();
      for (const [method, path] of RULE_PATHS) {
        const caller = await authAs(ticket, method, path);
        expect([path, caller.kind, caller.user?.id, caller.token?.sandboxId, caller.egress]).toEqual([path, "sandbox", "id-alice", id, true]);
      }
      // GET /identity/token: the identity header.
      const identity = await service.fetch(
        new Request("http://control.test/identity/token?resource=https://management.azure.com/", { headers: { "x-identity-header": ticket } }),
      );
      expect(identity.status).toBe(200);
      // The Azure forward path: the call goes on.
      const forward = await service.fetch(
        new Request("http://control.test/azure/forward", {
          headers: { authorization: `Bearer ${ticket}`, "x-fake-original-host": "management.azure.com", "x-fake-original-target": "/subscriptions?api-version=1" },
        }),
      );
      expect(forward.status).toBe(200);
      expect(forwarded).toHaveLength(1);
      expect(await egress(ticket)).toBe(200);
    });

    test("the ticket is refused on /v1 and on each path that makes a token", async () => {
      const { id, ticket } = await sandbox();
      for (const [method, path] of [
        ["GET", "/v1/me"],
        ["POST", `/v1/sandboxes/${id}/token`],
        ["POST", "/v1/sandboxes/sbx_child/token"],
        ["POST", "/v1/sandboxes"],
        ["GET", "/v1/sandboxes"],
        ["PUT", `/v1/sandboxes/${id}`],
        ["POST", "/v1/sessions"],
        ["GET", "/v1/logins"],
      ] as const) {
        const answer = await api(ticket, method, path, method === "GET" ? undefined : {});
        expect([path, answer.status]).toEqual([path, 401]);
        expect(answer.body.error.message).toContain("paths of the egress rules");
      }
      // The identity endpoint with another method, and a path next to a rule path.
      expect((await authAs(ticket, "POST", "/identity/token")).status).toBe(401);
      expect((await authAs(ticket, "GET", "/feeds/forward/docker-host")).status).toBe(401);
      expect((await authAs(ticket, "GET", "/gatewayx")).status).toBe(401);
      expect((await store.getSandbox("id-alice", "sbx_child"))).toBeNull();
    });

    test("egressPath: exactly the paths of the rules", () => {
      for (const [method, path] of RULE_PATHS) expect(egressPath(method, path)).toBe(true);
      expect(egressPath("GET", "/identity/token")).toBe(true);
      expect(egressPath("GET", "/relay")).toBe(true);
      for (const [method, path] of [
        ["GET", "/v1/me"], ["POST", "/v1/sandboxes/x/token"], ["POST", "/identity/token"], ["GET", "/identity/tokens"],
        ["GET", "/feeds/forward/docker-host"], ["GET", "/azure/forwardx"], ["GET", "/"], ["GET", "/gatewayx/a"], ["GET", "/app/"],
      ]) {
        expect([path, egressPath(method!, path!)]).toEqual([path, false]);
      }
    });

    test("the ticket is refused after its end, after a change of the placement, and when it is changed", async () => {
      const { id, ticket } = await sandbox();
      // A change of one character of the sealed part, a ticket of another seal key, a ticket of another purpose.
      const sealed = ticket.slice(4);
      const flipped = `sbe_${sealed.slice(0, 20)}${sealed[20] === "A" ? "B" : "A"}${sealed.slice(21)}`;
      expect(await egress(flipped)).toBe(401);
      const entry = await entryOf(id);
      const facts = (await openEgressTicket(sealer, ticket))!;
      const otherKey = await sealEgressTicket(await AesSealer.fromBase64(AesSealer.newKey()), facts);
      expect(await egress(otherKey)).toBe(401);
      const wrongPurpose = `sbe_${await sealer.seal(JSON.stringify({ ...facts, p: "child" }), "egress-ticket")}`;
      expect(await egress(wrongPurpose)).toBe(401);
      // A ticket with a later end that this control plane did not put in the rules: valid form, but the end is in it.
      const longer = await sealEgressTicket(sealer, { ...facts, x: START + 100 * HOUR });
      expect(await egress(longer)).toBe(200);
      expect(await egress(`sbt_${sealed}`)).toBe(401);

      // The end: one millisecond before it the ticket holds; at it, it does not.
      clock = START + EGRESS_TICKET_MS - 1;
      expect(await egress(ticket)).toBe(200);
      clock = START + EGRESS_TICKET_MS;
      const ended = await authAs(ticket, "GET", "/bridge/v1/program");
      expect(ended).toEqual({ status: 401, message: expect.stringContaining("has ended") });

      // A new placement (a recreate with the next generation): the ticket of the old placement stops at once.
      clock = START;
      expect(await egress(ticket)).toBe(200);
      const made = await cloud.create({ sandboxId: id, generation: 2, spec: { name: "tk", backend: "azure", image: "sand-base" } });
      await store.putSandbox({ ...entry, cloud: { ...entry.cloud!, ref: made.ref, generation: 2 } });
      expect(await egress(ticket)).toBe(401);
      // The same reference with another generation also stops it.
      await store.putSandbox({ ...entry, cloud: { ...entry.cloud!, generation: entry.cloud!.generation + 1 } });
      expect(await egress(ticket)).toBe(401);
      await store.putSandbox(entry);
      expect(await egress(ticket)).toBe(200);
      // A revoke of the tokens of the sandbox stops it too.
      await store.revokeSandbox("id-alice", id, new Date(clock).toISOString());
      expect(await egress(ticket)).toBe(401);
    });

    test("a ticket never makes a child token, and a person's token request does not show it", async () => {
      const { id, ticket } = await sandbox();
      const answer = await api("alice", "POST", `/v1/sandboxes/${id}/token`);
      expect(answer.body.rules).toBe("kept");
      expect(JSON.stringify(answer.body)).not.toContain("sbe_");
      expect(JSON.stringify(answer.body)).not.toContain("sbt_");
      expect((await api(ticket, "POST", "/v1/sandboxes/sbx_new/token")).status).toBe(401);
      const audit = (await store.listAudit(100)).filter((event) => event.action === "sandbox.token");
      for (const event of audit) expect(JSON.stringify(event)).not.toContain(ticket);
    });
  });

  describe("the renewal", () => {
    test("the sweep renews the rules before the end, with a margin, once; the old ticket stops after the grace", async () => {
      const { id, ticket } = await sandbox();
      expect(cloud.ruleCalls).toBe(1);
      // 5 hours later 3 hours are left: more than the margin of 2 hours, nothing changes.
      clock = START + 5 * HOUR;
      expect(await service.renewEgressTickets()).toEqual({ renewed: [], hosts: [] });
      expect(cloud.ruleCalls).toBe(1);
      // At 6 hours the ticket is due.
      clock = START + EGRESS_TICKET_MS - EGRESS_RENEW_MS;
      expect(await service.renewEgressTickets()).toEqual({ renewed: [id], hosts: [] });
      expect(cloud.ruleCalls).toBe(2);
      const next = await ticketOf(id);
      expect(next).not.toBe(ticket);
      expect((await openEgressTicket(sealer, next))!.x).toBe(clock + EGRESS_TICKET_MS);
      expect((await entryOf(id)).rules!.expiresAt).toBe(new Date(clock + EGRESS_TICKET_MS).toISOString());
      // The old ticket holds only for the grace of the change (the policy can still send it), then only the current one.
      expect(await egress(next)).toBe(200);
      expect(await egress(ticket)).toBe(200);
      clock += EGRESS_GRACE_MS;
      expect(await egress(next)).toBe(200);
      expect(await egress(ticket)).toBe(401);
      // A second sweep at once changes nothing.
      expect(await service.renewEgressTickets()).toEqual({ renewed: [], hosts: [] });
      expect(cloud.ruleCalls).toBe(2);
      const event = (await store.listAudit(1))[0]!;
      expect(event).toMatchObject({ action: "sandbox.token", detail: { sandboxId: id, rules: "set", reason: "renew" } });

      // Over a day of sweeps at each 5 minutes: 4 rule changes for a running sandbox (one each 6 hours). (Not each
      // minute: on a remote store each sweep is a request, and 1440 of them took most of the time of the test.)
      const before = cloud.ruleCalls;
      const dayStart = clock;
      for (let minute = 5; minute <= 24 * 60; minute += 5) {
        clock = dayStart + minute * 60_000;
        await service.renewEgressTickets();
      }
      expect(cloud.ruleCalls - before).toBe(4);
      expect(await egress(await ticketOf(id))).toBe(200);
    });

    test("a token request with a ticket that is due also renews it", async () => {
      const { id, ticket } = await sandbox();
      clock = START + 7 * HOUR;
      expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("set");
      expect(await ticketOf(id)).not.toBe(ticket);
    });

    test("a stopped sandbox is not renewed; its start after the end gives a fresh ticket before use", async () => {
      const { id, ticket } = await sandbox();
      expect((await api("alice", "POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);
      const calls = cloud.ruleCalls;
      clock = START + 10 * HOUR;
      expect(await service.renewEgressTickets()).toEqual({ renewed: [], hosts: [] });
      expect(cloud.ruleCalls).toBe(calls);
      expect(await egress(ticket)).toBe(401);
      // The start sets the rules before the sandbox runs its programs.
      expect((await api("alice", "POST", `/v1/sandboxes/${id}/start`)).status).toBe(200);
      expect(cloud.ruleCalls).toBe(calls + 1);
      const fresh = await ticketOf(id);
      expect(fresh).not.toBe(ticket);
      expect((await openEgressTicket(sealer, fresh))!.x).toBe(clock + EGRESS_TICKET_MS);
      expect(await egress(fresh)).toBe(200);
    });

    test("a failed renewal waits 2 minutes before the next try, and the ticket still holds", async () => {
      const { id, ticket } = await sandbox();
      clock = START + 6 * HOUR + 1;
      const setRules = cloud.requestRules!.setRules;
      let fail = true;
      cloud.requestRules!.setRules = async (placement, list) => {
        if (fail) throw new Error("the egress policy API is busy");
        return setRules(placement, list);
      };
      const error = console.error;
      const errors: string[] = [];
      console.error = (...args: unknown[]) => void errors.push(args.join(" "));
      try {
        expect(await service.renewEgressTickets()).toEqual({ renewed: [], hosts: [] });
        expect(errors.join("\n")).toContain(`the rules of the sandbox ${id} were not renewed`);
        expect(await egress(ticket)).toBe(200);
        fail = false;
        clock += 60_000;
        expect(await service.renewEgressTickets()).toEqual({ renewed: [], hosts: [] });
        clock += 60_000;
        expect(await service.renewEgressTickets()).toEqual({ renewed: [id], hosts: [] });
      } finally {
        console.error = error;
      }
      expect(await egress(ticket)).toBe(200);
      clock += EGRESS_GRACE_MS;
      expect(await egress(ticket)).toBe(401);
      expect(await egress(await ticketOf(id))).toBe(200);
    });
  });

  describe("the upgrade from the rules of 0.31 (the sandbox token in the policy)", () => {
    /** The state that 0.31 left: rules with the sandbox token, a rules record with no end. */
    async function legacy(): Promise<{ id: string; token: string }> {
      const { id } = await sandbox("old");
      const entry = await entryOf(id);
      const token = `sbt_${"7".repeat(43)}`;
      await store.revokeSandbox("id-alice", id, new Date(clock).toISOString());
      await store.putSandboxToken({ hash: await hashToken(token), userId: "id-alice", sandboxId: id, parentHash: null, createdAt: new Date(clock).toISOString(), revokedAt: null });
      const { expiresAt: _, ...old } = entry.rules!;
      await store.setSandboxRules("id-alice", id, { ...old, hash: await hashToken(token) });
      return { id, token };
    }

    test("the sandbox token of an old policy works until the next rule change; the sweep makes that change first", async () => {
      const { id, token } = await legacy();
      // The old policy works as before: on the rule paths and on GET /v1/me (the bearer path of 0.31).
      expect(await egress(token)).toBe(200);
      expect((await api(token, "GET", "/v1/me")).body.sandboxId).toBe(id);
      const identity = await service.fetch(
        new Request("http://control.test/identity/token?resource=https://management.azure.com/", { headers: { "x-identity-header": token } }),
      );
      expect(identity.status).toBe(200);
      // The first sweep after the upgrade replaces it (a rules record with no end is due at once).
      const calls = cloud.ruleCalls;
      expect(await service.renewEgressTickets()).toEqual({ renewed: [id], hosts: [] });
      expect(cloud.ruleCalls).toBe(calls + 1);
      const ticket = await ticketOf(id);
      expect(ticket).toStartWith("sbe_");
      expect(await egress(ticket)).toBe(200);
      expect(await egress(token)).toBe(401);
      expect((await api(token, "GET", "/v1/me")).status).toBe(401);
      const event = (await store.listAudit(1))[0]!;
      expect(event).toMatchObject({ action: "sandbox.token", detail: { sandboxId: id, rules: "set", reason: "upgrade" } });
    });

    test("a fresh token (--new-token) replaces an old policy at once", async () => {
      const { id, token } = await legacy();
      expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`, { fresh: true })).body.rules).toBe("set");
      expect(await egress(token)).toBe(401);
      expect(await ticketOf(id)).toStartWith("sbe_");
    });
  });

  describe("the swap: a change of the rules while the egress still sends the ticket before", () => {
    /** The answer of the control plane to a ticket on a path of the rules: 200, or "401 <code>". */
    async function answer(ticket: string): Promise<string | number> {
      const response = await service.fetch(new Request("http://control.test/bridge/v1/program", { headers: { authorization: `Bearer ${ticket}` } }));
      if (response.status !== 401) return 200;
      const body: unknown = await response.json();
      const error = body && typeof body === "object" && "error" in body ? body.error : null;
      return `401 ${error && typeof error === "object" && "code" in error ? String(error.code) : "?"}`;
    }
    /** A change of the rules on the same placement (as a relay grant that starts or ends): the ticket that it replaced. */
    async function change(id: string): Promise<string> {
      const before = await ticketOf(id);
      const rules = (await entryOf(id)).rules!;
      // The rules are due now (the shape of the rules of this deployment cannot change in a test with no feeds or relay).
      await store.setSandboxRules("id-alice", id, { ...rules, expiresAt: new Date(clock).toISOString() });
      expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("set");
      expect(await ticketOf(id)).not.toBe(before);
      return before;
    }

    test("the ticket before holds for the grace as the caller of the current record, then gets egress_ticket_replaced", async () => {
      const { id, ticket } = await sandbox();
      clock = START + EGRESS_TICKET_MS - EGRESS_RENEW_MS;
      expect(await service.renewEgressTickets()).toEqual({ renewed: [id], hosts: [] });
      const next = await ticketOf(id);
      const entry = await entryOf(id);
      expect(await answer(ticket)).toBe(200);
      const caller = await authAs(ticket, "GET", "/bridge/v1/program");
      expect([caller.kind, caller.token.hash, caller.egress]).toEqual(["sandbox", entry.rules!.hash, true]);
      // The old record itself is revoked: only the grace of the rules record admits the ticket.
      expect((await store.getSandboxToken((await openEgressTicket(sealer, ticket))!.t))!.revokedAt).not.toBeNull();
      clock += EGRESS_GRACE_MS - 1;
      expect(await answer(ticket)).toBe(200);
      clock += 1;
      expect(await answer(ticket)).toBe(`401 ${EGRESS_TICKET_REPLACED}`);
      expect(await answer(next)).toBe(200);
      // Not after a change of the generation of the placement.
      clock -= 1;
      await store.putSandbox({ ...entry, cloud: { ...entry.cloud!, generation: entry.cloud!.generation + 1 } });
      expect(await answer(ticket)).toBe("401 unauthenticated");
      expect(await answer(next)).toBe("401 unauthenticated");
    });

    test("the new ticket holds as soon as the egress sends it, before the change of the rules returns", async () => {
      const { id, ticket } = await sandbox();
      const rules = (await entryOf(id)).rules!;
      await store.setSandboxRules("id-alice", id, { ...rules, expiresAt: new Date(clock).toISOString() });
      const seen: (string | number)[] = [];
      cloud.inEffect = async () => {
        // The egress sends the new ticket now (a relay that starts, a renewal), and the old one can still come.
        seen.push(await answer(await ticketOf(id)), await answer(ticket));
      };
      expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("set");
      expect(seen).toEqual([200, 200]);
      expect(await answer(await ticketOf(id))).toBe(200);
      expect(await answer(ticket)).toBe(200);
    });

    test("a change of the rules that fails keeps the ticket before; the new ticket stops", async () => {
      const { id, ticket } = await sandbox();
      const rules = (await entryOf(id)).rules!;
      await store.setSandboxRules("id-alice", id, { ...rules, expiresAt: new Date(clock).toISOString() });
      let next = "";
      cloud.inEffect = async () => {
        next = await ticketOf(id);
        expect(await answer(next)).toBe(200);
      };
      cloud.failNext = true;
      expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).status).not.toBe(200);
      expect(next).not.toBe(ticket);
      expect(await answer(next)).toBe("401 unauthenticated");
      expect(await answer(ticket)).toBe(200);
      expect((await entryOf(id)).rules!.hash).toBe(rules.hash);
    });

    test("changes in a row: each ticket before holds in its grace; the oldest beyond EGRESS_REPLACED_MAX stops", async () => {
      const { id } = await sandbox();
      const before: string[] = [];
      for (let n = 0; n < EGRESS_REPLACED_MAX + 1; n++) before.push(await change(id));
      expect(await answer(await ticketOf(id))).toBe(200);
      expect(await answer(before[0]!)).toBe("401 unauthenticated");
      for (const ticket of before.slice(1)) expect(await answer(ticket)).toBe(200);
    });

    test("a fresh token stops the ticket before at once, also one in its grace", async () => {
      const { id } = await sandbox();
      const first = await change(id);
      const second = await ticketOf(id);
      expect(await answer(first)).toBe(200);
      expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`, { fresh: true })).body.rules).toBe("set");
      expect(await answer(first)).toBe("401 unauthenticated");
      expect(await answer(second)).toBe("401 unauthenticated");
      expect(await answer(await ticketOf(id))).toBe(200);
      expect((await entryOf(id)).rules!.replaced).toBeUndefined();
    });

    test("a revoke stops the ticket before at once, in its grace and after it", async () => {
      const { id } = await sandbox();
      const first = await change(id);
      await store.revokeSandbox("id-alice", id, new Date(clock).toISOString());
      expect(await answer(first)).toBe("401 unauthenticated");
      expect(await answer(await ticketOf(id))).toBe("401 unauthenticated");
      clock += EGRESS_GRACE_MS;
      expect(await answer(first)).toBe("401 unauthenticated");
    });

    describe("the bridge behind the egress of the sandbox", () => {
      const folders: string[] = [];
      const stops: (() => Promise<void>)[] = [];
      afterEach(async () => {
        for (const stop of stops.splice(0)) await stop();
        for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
      });

      // The bridge runs its own reconnect timers (retryMs) on the real clock. Each wait of the test looks again after
      // each answer of the control plane to the bridge, each log line, each change of the spool, and the end of the bridge.

      /**
       * A cloud sandbox with a chat session, and a bridge whose requests go through the egress of the fake backend: it
       * adds the ticket of the policy that the egress applies now (`cloud.applied`), as Azure does.
       */
      async function rig() {
        const sessions = await opened.sessions();
        const plane = new ControlPlane({
          store, sessions, verifier, allowedUsers: new Set(["id-alice"]), sealer, providers: [], cloud, cloudImage: "sand-base",
          cloudLocation: "testregion", plainRules: true, publicUrl: "http://control.test", now: () => new Date(clock),
        } as ConstructorParameters<typeof ControlPlane>[0]);
        const changes = new Changes();
        watchHub(plane.sessions!.hub, changes);
        /** The fields of the answers that the rig reads. */
        type Answer = { sandbox?: { sandboxId: string }; session?: { id: string }; rules?: string; bridge?: boolean };
        const call = async (method: string, path: string, body?: unknown) => {
          const response = await plane.fetch(new Request(`http://control.test${path}`, {
            method, headers: { authorization: "Bearer alice", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
          }));
          return { status: response.status, body: (await response.json()) as Answer };
        };
        const made = await call("POST", "/v1/sandboxes", { name: "swap" });
        expect(made.status).toBe(201);
        const id = made.body.sandbox!.sandboxId;
        expect((await call("POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("set");
        const created = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", title: "swap", sandboxId: id });
        expect(created.status).toBe(201);
        const sessionId = created.body.session!.id;
        const ref = (await entryOf(id)).cloud!.ref;
        const sent: string[] = [];
        const folder = mkdtempSync(join(tmpdir(), "sand-swap-"));
        folders.push(folder);
        const spool = Spool.open(join(folder, sessionId));
        watchCalls(spool, ["add", "ack", "adopt"], changes);
        const logs: string[] = [];
        const inflight = new Set<Promise<Response>>();
        const bridge = new Bridge({
          baseUrl: "http://control.test",
          token: null,
          sessionId,
          spool,
          retryMs: [5, 20],
          log: (line) => {
            logs.push(line);
            changes.bump();
          },
          fetch: async (request) => {
            const rule = (cloud.applied.get(ref) ?? []).find((item) => item.path === "/bridge/*")!;
            const headers = new Headers(request.headers);
            for (const [name, value] of Object.entries(rule.headers)) headers.set(name, value);
            sent.push(headers.get("authorization")!.replace(/^Bearer /, ""));
            const answer = plane.fetch(new Request(request, { headers }));
            inflight.add(answer);
            let response: Response;
            try {
              response = await answer;
            } finally {
              inflight.delete(answer);
              changes.bump();
            }
            // As a fetch over the network: an abort before the answer rejects it (the control plane in this process
            // does not see the signal; its stream would stay open), and cancels the stream of the answer.
            if (request.signal.aborted) {
              await response.body?.cancel().catch(() => {});
              throw new DOMException("the request was aborted", "AbortError");
            }
            return response;
          },
        });
        const adapter: ChatAdapter = {
          harness: "omp", capabilities: [], harnessVersion: undefined, processNumber: 1, native: () => undefined,
          start: async () => {}, running: () => true, prompt: async () => {}, interrupt: async () => {}, answer: async () => {},
          configure: async () => {}, stop: async () => {},
        };
        bridge.adapter = adapter;
        let ended: "stopped" | "refused" | null = null;
        const running = bridge
          .run()
          .then(() => void (ended = "stopped"), (error) => void (ended = error instanceof BridgeRefused ? "refused" : "stopped"))
          .finally(changes.bump);
        stops.push(async () => {
          bridge.stop();
          await running;
          // Nothing of this control plane may run on in the next test (on sqliteless the next test resets the database):
          // the requests of the bridge that the control plane still answers, and its work in the background.
          await Promise.allSettled([...inflight]);
          plane.sessions?.stopRecovery();
          await plane.sessions?.settled();
          plane.dockerHosts?.close();
        });
        await changes.when(async () => (await call("GET", `/v1/sessions/${sessionId}`)).body.bridge === true);
        let n = 0;
        /** An event of the harness; true when the control plane acknowledged every event of the spool. */
        const emit = () => bridge.events([{ promptId: null, event: { type: "notice", level: "info", message: `event ${++n}` } }]);
        const delivered = () => spool.acked === spool.bridgeSeq && spool.bridgeSeq === n;
        return { id, call, bridge, spool, logs, sent, emit, delivered, ended: () => ended, when: changes.when.bind(changes) };
      }

      test("the bridge keeps going through the swap, connects again after the grace, and delivers each event once", async () => {
        const r = await rig();
        const old = await ticketOf(r.id);
        r.emit();
        await r.when(r.delivered);
        // A change of the rules (the renewal; a relay grant that starts or ends is the same) that Azure applies late.
        cloud.lag = true;
        clock = START + EGRESS_TICKET_MS - EGRESS_RENEW_MS;
        expect(await service.renewEgressTickets()).toEqual({ renewed: [r.id], hosts: [] });
        expect(await ticketOf(r.id)).not.toBe(old);
        // In the grace the egress still sends the old ticket, and the control plane takes it.
        r.emit();
        await r.when(r.delivered);
        expect(r.sent.at(-1)).toBe(old);
        // After the grace: 401 egress_ticket_replaced; the bridge connects again and keeps its spool.
        clock += EGRESS_GRACE_MS;
        r.emit();
        await r.when(() => r.logs.some((line) => line.includes(EGRESS_TICKET_REPLACED)));
        expect(r.delivered()).toBe(false);
        expect(r.ended()).toBeNull();
        // Azure applies the new policy: the next connection delivers the event.
        cloud.apply();
        await r.when(r.delivered);
        expect(r.ended()).toBeNull();
        expect(r.sent.at(-1)).toBe(await ticketOf(r.id));
        expect(r.logs.some((line) => line.includes("stopping"))).toBe(false);
      });

      test("a revoke in the grace stops the bridge", async () => {
        const r = await rig();
        cloud.lag = true;
        clock = START + EGRESS_TICKET_MS - EGRESS_RENEW_MS;
        expect(await service.renewEgressTickets()).toEqual({ renewed: [r.id], hosts: [] });
        await store.revokeSandbox("id-alice", r.id, new Date(clock).toISOString());
        r.emit();
        await r.when(() => r.ended() !== null);
        expect(r.logs.some((line) => line.includes("401") && line.includes("unauthenticated"))).toBe(true);
        expect(r.logs.some((line) => line.includes(EGRESS_TICKET_REPLACED))).toBe(false);
      });

      test("a fresh token stops the bridge while the egress still sends the ticket before", async () => {
        const r = await rig();
        cloud.lag = true;
        expect((await r.call("POST", `/v1/sandboxes/${r.id}/token`, { fresh: true })).body.rules).toBe("set");
        r.emit();
        await r.when(() => r.ended() !== null);
        expect(r.logs.some((line) => line.includes(EGRESS_TICKET_REPLACED))).toBe(false);
      });
    });
  });
});
