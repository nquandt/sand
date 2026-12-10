import { afterEach, expect, test } from "bun:test";
import { AZURE_AGENT_DEFAULT_LIMITS, azureResources } from "../src/backends/azure.ts";
import { FakeBackend } from "../src/backends/fake.ts";
import type { DockerHosts } from "../src/contract/backend.ts";
import type { ExecRequest, ExecResult, Placement } from "../src/contract/types.ts";
import { dockerHostSettings } from "../src/control/docker-host.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer, type Sealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";
import { FakeLink } from "./fake-link.ts";

/** Slice 5 of docs/docker-design.md: the default size of an Azure agent sandbox (its containers run on a Docker host). */

const SANDBOX_LINK = "ab".repeat(32);
const EMPTY_MANIFEST = { version: 1 as const, at: "2026-11-30T10:00:00.000Z", bridgeSeq: 0, native: [], repos: [], files: [], excluded: [], excludedMore: 0, rebuildable: [], harnessVersion: null, image: null };

class SizedCloud extends FakeBackend {
  /** The spec of each create, in order. */
  readonly specs: Parameters<FakeBackend["create"]>[0]["spec"][] = [];
  readonly dockerHosts: DockerHosts = {
    create: async () => ({ backend: "azure", ref: "dh-1", generation: 0 }),
    dial: async () => {
      throw new Error("no Docker in this test");
    },
    list: async () => [],
  };
  override async create(input: Parameters<FakeBackend["create"]>[0]) {
    this.specs.push(input.spec);
    return super.create(input);
  }
  override async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    if (request.argv[0] === "sh" && request.argv[2]?.includes("sand-link")) {
      return { exitCode: 0, stdout: new TextEncoder().encode(`${SANDBOX_LINK}\n`), stderr: new Uint8Array() };
    }
    if (request.argv[0] === "sh") return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
    return super.exec(placement, request);
  }
}

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

interface Shared {
  cloud: SizedCloud;
  store: SqliteStore;
  sessions: SessionStore;
  sealer: Sealer;
  link: FakeLink;
}

const services: ControlPlane[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dockerHosts?.close();
});

async function shared(kind: "azure" | "docker" = "azure"): Promise<Shared> {
  const cloud = new SizedCloud({ kind });
  return { cloud, store: new SqliteStore(), sessions: await sqliteSessionStore(), sealer: await AesSealer.fromBase64(AesSealer.newKey()), link: new FakeLink() };
}

/** A control plane on the shared parts; `dockerHosts` is SAND_DOCKER_HOSTS (on or off). */
function controlPlane(parts: Shared, dockerHosts: boolean) {
  const service = new ControlPlane({
    store: parts.store,
    sessions: parts.sessions,
    verifier,
    allowedUsers: new Set(["id-alice"]),
    sealer: parts.sealer,
    providers: [],
    cloud: parts.cloud,
    cloudLocation: "testregion",
    linkEndpoint: parts.link.endpoint,
    link: parts.link,
    dockerHosts: dockerHostSettings(dockerHosts ? {} : { SAND_DOCKER_HOSTS: "0" }),
  });
  services.push(service);
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await service.fetch(new Request(`http://control.test${path}`, {
      method,
      headers: { authorization: "Bearer alice", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: answer.status, body: (await answer.json()) as any };
  };
  const roll = async (id: string) => {
    const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat" && s.currentSandboxId === id);
    await parts.sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });
    const rolled = await call("POST", `/v1/sandboxes/${id}/roll`, {});
    expect(rolled.status).toBe(200);
  };
  return { service, call, roll };
}

const SMALL = { cpus: 1, memoryMb: 2048, diskGb: 20 };

test("the default is 1 core, 2 GiB, 20 GiB; with no limits the Azure backend stays 2 cores, 4 GiB", () => {
  expect(AZURE_AGENT_DEFAULT_LIMITS).toEqual(SMALL);
  expect(azureResources(AZURE_AGENT_DEFAULT_LIMITS)).toEqual({ cpu: "1000m", memory: "2048Mi", disk: "20480Mi" });
  expect(azureResources(undefined)).toEqual({ cpu: "2000m", memory: "4096Mi", disk: "20480Mi" });
});

for (const dockerHosts of [true, false]) {
  test(`Docker hosts ${dockerHosts ? "on" : "off"}: a new Azure sandbox with no limits gets 1 core, 2 GiB, kept for a roll`, async () => {
    const parts = await shared();
    const { service, call, roll } = controlPlane(parts, dockerHosts);
    expect(service.dockerHosts === undefined).toBe(!dockerHosts);
    const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
    expect(parts.cloud.specs.at(-1)!.limits).toEqual(SMALL);
    expect((await parts.store.getSandbox("id-alice", id))!.cloud!.spec!.limits).toEqual(SMALL);

    await roll(id);
    expect(parts.cloud.specs.length).toBe(2);
    expect(parts.cloud.specs.at(-1)!.limits).toEqual(SMALL);
  });
}

test("explicit limits stay as given, also for a roll", async () => {
  const parts = await shared();
  const { call, roll } = controlPlane(parts, true);
  const id = (await call("POST", "/v1/sandboxes", { name: "big", harness: "omp", prepare: true, spec: { limits: { cpus: 2 } } })).body.sandbox.sandboxId;
  expect(parts.cloud.specs.at(-1)!.limits).toEqual({ cpus: 2 });
  expect(azureResources(parts.cloud.specs.at(-1)!.limits)).toEqual({ cpu: "2000m", memory: "4096Mi", disk: "20480Mi" });
  await roll(id);
  expect(parts.cloud.specs.at(-1)!.limits).toEqual({ cpus: 2 });
  // An empty object is no limits.
  await call("POST", "/v1/sandboxes", { name: "empty", spec: { limits: {} } });
  expect(parts.cloud.specs.at(-1)!.limits).toEqual(SMALL);
});

test("a sandbox from before, with no kept limits, does not shrink on a roll (2 cores, 4 GiB stay)", async () => {
  const parts = await shared();
  const { call, roll } = controlPlane(parts, true);
  const id = (await call("POST", "/v1/sandboxes", { name: "old", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  // A record of a sandbox made before the new default: its kept spec has no limits.
  const made = (await parts.store.getSandbox("id-alice", id))!;
  const { limits: _limits, ...keptBefore } = made.cloud!.spec!;
  await parts.store.putSandbox({ ...made, cloud: { ...made.cloud!, spec: keptBefore } });

  await roll(id);
  expect(parts.cloud.specs.length).toBe(2);
  expect(parts.cloud.specs.at(-1)!.limits).toBeUndefined();
  expect(azureResources(parts.cloud.specs.at(-1)!.limits)).toEqual({ cpu: "2000m", memory: "4096Mi", disk: "20480Mi" });
  expect((await parts.store.getSandbox("id-alice", id))!.cloud!.spec?.limits).toBeUndefined();
});

test("a Docker backend control plane gives no default limits", async () => {
  const parts = await shared("docker");
  const { call } = controlPlane(parts, true);
  await call("POST", "/v1/sandboxes", { name: "web" });
  expect(parts.cloud.specs.at(-1)!.limits).toBeUndefined();
});
