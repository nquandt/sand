import { beforeEach, describe, expect, test } from "bun:test";
import { parseDeploymentArgs } from "../scripts/deployment-config.ts";
import {
  type AgentIdentity,
  type AgentToken,
  type AgentTokenSource,
  audienceKey,
  audienceRefusal,
  parseAgentSettings,
  parseTokenAudienceDeny,
} from "../src/control/agents.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";

/**
 * The token audience rule of an agent identity (docs/agent-identity.md, "Token audiences"). The token source is a
 * fake: no network. It gives a JWT-shaped text whose `aud` is the resource, or the value of `aliases` for it.
 */

const TENANT = "11111111-1111-1111-1111-111111111111";
const BLUEPRINT = "d0000000-0000-0000-0000-00000000000d";
const OPEN = "a0000000-0000-0000-0000-0000000000a1";
const READER = "a0000000-0000-0000-0000-0000000000a2";
const LISTED = "a0000000-0000-0000-0000-0000000000a3";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const SAND_API = "5a000000-0000-0000-0000-0000000000ff";
const AGENTPLANE = "00000000-0000-4000-8000-0000000000a9";
const FOOTING_API = "f0000000-0000-0000-0000-0000000000f1";

const SETTINGS = JSON.stringify({
  blueprints: { dev: BLUEPRINT },
  identities: [
    { name: "open", blueprint: "dev", clientId: OPEN, users: ["*"], local: true },
    { name: "reader", blueprint: "dev", clientId: READER, users: ["*"], local: true, tokenAudiences: { deny: [`api://${FOOTING_API}/.default`] } },
    {
      name: "listed", blueprint: "dev", clientId: LISTED, users: ["*"], local: true,
      tokenAudiences: { allow: ["https://management.azure.com/", `api://${SAND_API}`], deny: ["https://vault.azure.net"] },
    },
  ],
});

function jwt(aud: string): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ aud })}.sig`;
}

class FakeTokens implements AgentTokenSource {
  calls: string[] = [];
  aliases: Record<string, string> = {};
  async token(identity: AgentIdentity, resource: string): Promise<AgentToken> {
    this.calls.push(`${identity.name} ${resource}`);
    return { accessToken: jwt(this.aliases[resource] ?? resource), expiresOn: 1_767_229_200 };
  }
}

describe("the settings", () => {
  const one = { name: "a", blueprint: "dev", clientId: OPEN, users: ["*"] };
  const parse = (tokenAudiences: unknown) => () =>
    parseAgentSettings(JSON.stringify({ blueprints: { dev: BLUEPRINT }, identities: [{ ...one, tokenAudiences }] }));

  test("the format, kept as the file has it", () => {
    const [open, reader, listed] = parseAgentSettings(SETTINGS).identities;
    expect(open!.tokenAudiences).toBeUndefined();
    expect(reader!.tokenAudiences).toEqual({ deny: [`api://${FOOTING_API}/.default`] });
    expect(listed!.tokenAudiences).toEqual({ allow: ["https://management.azure.com/", `api://${SAND_API}`], deny: ["https://vault.azure.net"] });
    // The deploy script writes the parsed settings back as SAND_IDENTITIES: the rule stays.
    expect(parseAgentSettings(JSON.stringify(parseAgentSettings(SETTINGS))).identities[2]!.tokenAudiences).toEqual(listed!.tokenAudiences);
  });

  test("errors", () => {
    expect(parse("x")).toThrow('"tokenAudiences" of "a" must be');
    expect(parse([])).toThrow('"tokenAudiences" of "a" must be');
    expect(parse({ only: ["api://x"] })).toThrow('unknown key "only"');
    expect(parse({ allow: [] })).toThrow("1 to 50 audiences");
    expect(parse({ deny: "api://x" })).toThrow("1 to 50 audiences");
    expect(parse({ deny: Array.from({ length: 51 }, (_, i) => `api://x${i}`) })).toThrow("1 to 50 audiences");
    expect(parse({ deny: ["https://x.test/ offline_access"] })).toThrow("not a resource");
    expect(parse({ deny: [5] })).toThrow("not a resource");
    expect(parse({})).not.toThrow();
  });

  test("SAND_TOKEN_AUDIENCE_DENY", () => {
    expect(parseTokenAudienceDeny(undefined)).toBeUndefined();
    expect(parseTokenAudienceDeny(" ")).toBeUndefined();
    expect(parseTokenAudienceDeny(`[" api://${AGENTPLANE} "]`)).toEqual([`api://${AGENTPLANE}`]);
    expect(() => parseTokenAudienceDeny("{")).toThrow("SAND_TOKEN_AUDIENCE_DENY must be a JSON list");
    expect(() => parseTokenAudienceDeny("[]")).toThrow("SAND_TOKEN_AUDIENCE_DENY must be a list of 1 to 50");
    expect(() => parseTokenAudienceDeny('["a b"]')).toThrow("not a resource");
  });

  test("the deploy profile and the flag", () => {
    const base = ["--subscription", "s", "--resource-group", "g", "--registry", "r", "--allowed-users", `["${ALICE}"]`];
    const profile = JSON.stringify({ tokenAudienceDeny: [`api://${AGENTPLANE}`, ` api://${FOOTING_API}/.default`] });
    expect(JSON.parse(parseDeploymentArgs(base, profile).values["token-audience-deny"]!)).toEqual([`api://${AGENTPLANE}`, `api://${FOOTING_API}/.default`]);
    const flag = parseDeploymentArgs([...base, "--token-audience-deny", `["${AGENTPLANE}"]`], profile).values;
    expect(JSON.parse(flag["token-audience-deny"]!)).toEqual([AGENTPLANE]);
    expect(parseDeploymentArgs(base).values["token-audience-deny"]).toBeUndefined();
    expect(() => parseDeploymentArgs(base, JSON.stringify({ tokenAudienceDeny: "api://x" }))).toThrow("tokenAudienceDeny must be a list");
    expect(() => parseDeploymentArgs([...base, "--token-audience-deny", "nope"])).toThrow("--token-audience-deny must be a JSON list");
  });
});

describe("the rule", () => {
  test("one audience in its forms", () => {
    const forms = [`api://${AGENTPLANE}`, `API://${AGENTPLANE.toUpperCase()}/`, `api://${AGENTPLANE}/.default`, AGENTPLANE, `${AGENTPLANE}/.default`];
    expect(new Set(forms.map(audienceKey))).toEqual(new Set([AGENTPLANE]));
    expect(audienceKey("https://management.azure.com/")).toBe(audienceKey("https://management.azure.com/.default"));
    // Only an app ID is a second form: a named URI stays itself.
    expect(audienceKey("api://agentplane")).toBe("api://agentplane");
  });

  test("deployment deny, then identity deny, then allow (allow only for the requested resource)", () => {
    const deny = new Set([audienceKey(`api://${AGENTPLANE}`)]);
    const identity = { tokenAudiences: { allow: ["https://graph.microsoft.com", `api://${AGENTPLANE}`], deny: ["https://vault.azure.net/"] } };
    expect(audienceRefusal(identity, `api://${AGENTPLANE}/.default`, deny, true)).toBe("deployment_deny");
    expect(audienceRefusal(identity, "https://vault.azure.net", deny, true)).toBe("identity_deny");
    expect(audienceRefusal(identity, "https://management.azure.com", deny, true)).toBe("not_allowed");
    expect(audienceRefusal(identity, "https://management.azure.com", deny, false)).toBeNull();
    expect(audienceRefusal(identity, "https://graph.microsoft.com/.default", deny, true)).toBeNull();
    // No rule: each audience but the denied ones of the deployment.
    expect(audienceRefusal({}, "https://management.azure.com", new Set(), true)).toBeNull();
    expect(audienceRefusal({}, AGENTPLANE, deny, false)).toBe("deployment_deny");
  });
});

describe("the token endpoint of a sandbox", () => {
  const verifier: UserVerifier = {
    async verify(token) {
      if (token !== "alice") throw new IdentityError("the token is not valid");
      return { id: ALICE, tenant: TENANT, login: "alice@example.test" };
    },
  };
  let store: SqliteStore;
  let tokens: FakeTokens;
  let clock: Date;

  async function setup(tokenAudienceDeny?: string[]) {
    store = new SqliteStore();
    tokens = new FakeTokens();
    clock = new Date("2026-01-01T00:00:00Z");
    const service = new ControlPlane({
      store,
      verifier,
      allowedUsers: new Set([ALICE]),
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
      apiClientId: SAND_API,
      ...(tokenAudienceDeny ? { tokenAudienceDeny } : {}),
      agents: { tenantId: TENANT, settings: parseAgentSettings(SETTINGS), tokens },
      now: () => clock,
    });
    const api = async (token: string, method: string, path: string, body?: unknown) => {
      const answer = await service.fetch(new Request(`http://control.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }));
      return (await answer.json()) as any;
    };
    /** A local sandbox with the identity, and its sandbox token. */
    const sandbox = async (identity: string, id = `sbx_${identity}`) => {
      await api("alice", "PUT", `/v1/sandboxes/${id}`, { name: id, backend: "docker", location: "laptop", state: "running", identity });
      return (await api("alice", "POST", `/v1/sandboxes/${id}/token`)).token as string;
    };
    const token = async (sandboxToken: string, resource: string) => {
      const answer = await service.fetch(new Request(
        `http://control.test/identity/token?api-version=2019-08-01&resource=${encodeURIComponent(resource)}`,
        { headers: { "x-identity-header": sandboxToken } },
      ));
      return { status: answer.status, body: (await answer.json()) as any };
    };
    /** The `token.refused` rows, oldest first. */
    const refusals = async () =>
      (await store.listAudit(100)).filter((entry) => entry.action === "token.refused").map((entry) => entry.detail as Record<string, unknown>).reverse();
    return { sandbox, token, refusals };
  }

  beforeEach(() => {
    clock = new Date("2026-01-01T00:00:00Z");
  });

  test("no rule and no deployment list: each audience but the API of sand, as before", async () => {
    const { sandbox, token, refusals } = await setup();
    const open = await sandbox("open");
    expect((await token(open, `api://${AGENTPLANE}`)).status).toBe(200);
    expect((await token(open, "https://management.azure.com/")).status).toBe(200);
    const own = await token(open, `api://${SAND_API}`);
    expect(own.status).toBe(403);
    expect(own.body.error.message).toBe("a sandbox gets no token for the API of sand");
    expect(await refusals()).toEqual([]);
  });

  test("the deployment list refuses its audience in each form for each identity, before Entra", async () => {
    const { sandbox, token, refusals } = await setup([`api://${AGENTPLANE}`, `api://${FOOTING_API}`]);
    for (const name of ["open", "reader", "listed"]) {
      const sandboxToken = await sandbox(name);
      for (const resource of [`api://${AGENTPLANE}`, `api://${AGENTPLANE}/.default`, AGENTPLANE, `api://${FOOTING_API}/`]) {
        const answer = await token(sandboxToken, resource);
        expect(answer.status).toBe(403);
        expect(answer.body.error.code).toBe("token_audience");
        expect(answer.body.error.message).toContain("SAND_TOKEN_AUDIENCE_DENY");
        expect(answer.body.access_token).toBeUndefined();
      }
    }
    expect(tokens.calls).toEqual([]);
    expect((await token(await sandbox("open", "sbx_more"), "https://graph.microsoft.com")).status).toBe(200);
    // One row for each sandbox, identity and audience: the four forms of Agent Plane are one audience.
    const rows = await refusals();
    expect(rows).toHaveLength(6);
    expect(rows[0]).toEqual({ sandboxId: "sbx_open", identity: "open", audience: `api://${AGENTPLANE}`, reason: "deployment_deny" });
  });

  test("an identity's deny and allow", async () => {
    const { sandbox, token, refusals } = await setup();
    const reader = await sandbox("reader");
    const denied = await token(reader, `api://${FOOTING_API}`);
    expect(denied.status).toBe(403);
    expect(denied.body.error.message).toBe(`no token for the audience "api://${FOOTING_API}": the identity "reader" denies this audience (tokenAudiences.deny)`);
    expect((await token(reader, `api://${AGENTPLANE}`)).status).toBe(200);

    const listed = await sandbox("listed");
    expect((await token(listed, "https://management.azure.com/.default")).status).toBe(200);
    const other = await token(listed, "https://graph.microsoft.com");
    expect(other.status).toBe(403);
    expect(other.body.error.message).toContain("allows only its listed audiences");
    expect((await token(listed, "https://vault.azure.net")).body.error.message).toContain("tokenAudiences.deny");
    // The API of sand stays refused, also when an allow list names it.
    expect((await token(listed, `api://${SAND_API}`)).body.error.message).toBe("a sandbox gets no token for the API of sand");
    expect(tokens.calls).toEqual([`reader api://${AGENTPLANE}`, "listed https://management.azure.com/.default"]);
    expect((await refusals()).map((row) => [row.identity, row.reason])).toEqual([
      ["reader", "identity_deny"],
      ["listed", "not_allowed"],
      ["listed", "identity_deny"],
    ]);
  });

  test("a resource that Entra maps to a denied app: the token is dropped", async () => {
    const { sandbox, token, refusals } = await setup([`api://${AGENTPLANE}`]);
    tokens.aliases["api://agentplane"] = AGENTPLANE;
    const answer = await token(await sandbox("open"), "api://agentplane");
    expect(answer.status).toBe(403);
    expect(answer.body.access_token).toBeUndefined();
    expect(tokens.calls).toEqual(["open api://agentplane"]);
    expect((await refusals())[0]).toMatchObject({ audience: AGENTPLANE, reason: "deployment_deny" });
  });

  test("the audit row of a refusal: once an hour for a sandbox and an audience", async () => {
    const { sandbox, token, refusals } = await setup([`api://${AGENTPLANE}`]);
    const open = await sandbox("open");
    await token(open, `api://${AGENTPLANE}`);
    await token(open, AGENTPLANE);
    expect(await refusals()).toHaveLength(1);
    clock = new Date(clock.getTime() + 3_600_000);
    expect((await token(open, `api://${AGENTPLANE}`)).status).toBe(403);
    expect(await refusals()).toHaveLength(2);
  });
});
