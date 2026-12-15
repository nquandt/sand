import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASE_REPOSITORY, baseImageTags, deploymentCallerEnvironment, diskCreateArgs, diskImagePlan, freshLogin, gatewayKeySecrets, githubOidcLoginAvailable, LOGIN_MAX_AGE_MS, parseBaseImageRef, parseDeploymentArgs, parseStoreUrl, plannedGateways, platformStatusParameters, POSTGRES_REMOVED, relayAddressSpace, relayGroupPlan, relayImageSource, relayImageTag, RELAY_IMAGE_FILES, sandboxGroupIdentityKinds, stageImagePlan, storeParameters, tarExtractCall, waitForRelayProvisioningState } from "../scripts/deployment-config.ts";
import { parseGateways } from "../src/contract/gateway.ts";

const owner = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const other = "11111111-2222-3333-4444-555555555555";
const api = "12345678-1234-1234-1234-123456789abc";
const now = new Date("2026-11-24T12:00:00Z");
const profile = (extra: Record<string, unknown> = {}) => JSON.stringify({ allowedUsers: [owner], ...extra });

test("profile overlays old defaults and only explicit flags overlay the profile", () => {
  const { values } = parseDeploymentArgs(["--prefix", "override"], profile({
    subscription: "subscription", resourceGroup: "poc", registry: "registry", prefix: "profile",
    store: "sqlite", minReplicas: 1, noWeb: true, sandboxGroup: "sandboxes", releaseDir: "/local/release",
  }));
  expect(values.prefix).toBe("override");
  expect(values.store).toBe("sqlite");
  expect(values["min-replicas"]).toBe("1");
  expect(values["no-web"]).toBe(true);
  expect(values["sandbox-group"]).toBe("sandboxes");
  expect(values["release-dir"]).toBe("/local/release");
  expect(values["sync-interval"]).toBe("1s");
  expect(values["entra-scope"]).toBe("sand.use");
});

test("the deployment-wide Teams channel is opt-in and profiles can enable its Key Vault reference", () => {
  expect(parseDeploymentArgs([], profile()).values["notify-teams"]).toBe(false);
  expect(parseDeploymentArgs([], profile({ notifyTeams: true })).values["notify-teams"]).toBe(true);
  expect(parseDeploymentArgs(["--notify-teams"], profile()).values["notify-teams"]).toBe(true);
  expect(() => parseDeploymentArgs([], profile({ notifyTeams: "yes" }))).toThrow();
});

test("the base image step is off by default; the profile or the flag turns it on", () => {
  expect(parseDeploymentArgs([], profile()).values["base-image"]).toBe(false);
  expect(parseDeploymentArgs([], profile({ baseImage: true })).values["base-image"]).toBe(true);
  expect(parseDeploymentArgs(["--base-image"], profile()).values["base-image"]).toBe(true);
  expect(() => parseDeploymentArgs([], profile({ baseImage: "yes" }))).toThrow();
});

test("--base-image-if-needed is off by default; the profile or the flag turns it on", () => {
  expect(parseDeploymentArgs([], profile()).values["base-image-if-needed"]).toBe(false);
  expect(parseDeploymentArgs([], profile({ baseImageIfNeeded: true })).values["base-image-if-needed"]).toBe(true);
  expect(parseDeploymentArgs(["--base-image-if-needed"], profile()).values["base-image-if-needed"]).toBe(true);
  expect(() => parseDeploymentArgs([], profile({ baseImageIfNeeded: "yes" }))).toThrow();
});

test("the relay of the Docker tunnel is off by default; the profile or the flag turns it on", () => {
  const { values } = parseDeploymentArgs([], profile());
  expect(values["docker-relay"]).toBe(false);
  expect(values["relay-address-space"]).toBe("10.61.0.0/16");
  expect(parseDeploymentArgs([], profile({ dockerRelay: true, relayAddressSpace: "10.70.0.0/20" })).values).toMatchObject({ "docker-relay": true, "relay-address-space": "10.70.0.0/20" });
  expect(parseDeploymentArgs([], profile({ buildkitMirror: true })).values["buildkit-mirror"]).toBe(true);
  expect(parseDeploymentArgs([], profile({})).values["buildkit-mirror"]).toBe(false);
  expect(parseDeploymentArgs(["--docker-relay"], profile()).values["docker-relay"]).toBe(true);
  expect(() => parseDeploymentArgs([], profile({ dockerRelay: "yes" }))).toThrow();
});

test("the address space of the relay VNet: an IPv4 range of /16 to /23 at its start", () => {
  expect(relayAddressSpace("10.61.0.0/16")).toBe("10.61.0.0/16");
  expect(relayAddressSpace("10.70.4.0/23")).toBe("10.70.4.0/23");
  expect(() => relayAddressSpace("10.61.0.0/24")).toThrow("/16 to /23");
  expect(() => relayAddressSpace("10.61.0.0/8")).toThrow("/16 to /23");
  expect(() => relayAddressSpace("10.61.1.0/16")).toThrow("not the start");
  expect(() => relayAddressSpace("10.300.0.0/16")).toThrow();
  expect(() => relayAddressSpace("fd00::/48")).toThrow();
});

test("--stage-image: off by default; the profile or the flag gives the test name, the flag wins", () => {
  expect(parseDeploymentArgs([], profile()).values["stage-image"]).toBeUndefined();
  expect(parseDeploymentArgs([], profile({ stageImage: "sand-base-next" })).values["stage-image"]).toBe("sand-base-next");
  expect(parseDeploymentArgs(["--stage-image", "sand-base-rc"], profile({ stageImage: "sand-base-next" })).values["stage-image"]).toBe("sand-base-rc");
});

test("the staged disk image plan: only a test name, with a sandbox group; the default name is --base-image", () => {
  const values = (args: string[], extra: Record<string, unknown> = {}) => parseDeploymentArgs(args, profile({ sandboxGroup: "sandboxes", ...extra })).values;
  expect(stageImagePlan(values([]))).toBeNull();
  const plan = stageImagePlan(values(["--stage-image", "sand-base-next"]))!;
  expect(plan.name).toBe("sand-base-next");
  expect(plan.notes).toEqual([
    '--stage-image sand-base-next: only the disk image "sand-base-next" is made; the service, its settings and the default disk image do not change',
  ]);
  // The default name of the service (default or --sandbox-image) is refused: that would reach each new sandbox.
  expect(() => stageImagePlan(values(["--stage-image", "sand-base"]))).toThrow("default disk image of the service");
  expect(() => stageImagePlan(values(["--stage-image", "team-base", "--sandbox-image", "team-base"]))).toThrow("--base-image");
  expect(stageImagePlan(values(["--stage-image", "sand-base", "--sandbox-image", "team-base"]))!.name).toBe("sand-base");
  // A sandbox group is needed; a name must be a disk image name; --apps-only is another step.
  expect(() => stageImagePlan(parseDeploymentArgs(["--stage-image", "sand-base-next"], profile()).values)).toThrow("needs --sandbox-group");
  for (const bad of ["", "-next", "sand base", "sand/base", "x".repeat(64)]) {
    expect(() => stageImagePlan(values([`--stage-image=${bad}`]))).toThrow("not a disk image name");
  }
  expect(() => stageImagePlan(values(["--stage-image", "sand-base-next", "--apps-only"]))).toThrow("--apps-only");
  // The options of the default disk image are left out, with a note (a profile of the workflow can have them).
  const left = stageImagePlan(values(["--stage-image", "sand-base-next", "--base-image"], { baseImageIfNeeded: true }))!;
  expect(left.notes[1]).toBe("--stage-image: --base-image and --base-image-if-needed are left out (a deploy with no --stage-image makes the default disk image)");
});

const digest = `sha256:${"0123456789abcdef".repeat(4)}`;
const ref = `ghcr.io/nquandt/sand-base@${digest}`;

test("--base-image-ref: off by default; the profile or the flag gives the image by digest, the flag wins", () => {
  expect(parseDeploymentArgs([], profile()).values["base-image-ref"]).toBeUndefined();
  expect(parseDeploymentArgs([], profile({ baseImageRef: ref })).values["base-image-ref"]).toBe(ref);
  const other = `ghcr.io/contoso/sand-base@sha256:${"f".repeat(64)}`;
  expect(parseDeploymentArgs(["--base-image-ref", other], profile({ baseImageRef: ref })).values["base-image-ref"]).toBe(other);
  expect(parseDeploymentArgs([`--base-image-ref= ${ref} `], profile()).values["base-image-ref"]).toBe(ref);
  // Empty (the workflow with no image) is not set: the disk image is built from the source.
  expect(parseDeploymentArgs(["--base-image-ref", ""], profile()).values["base-image-ref"]).toBeUndefined();
  expect(() => parseDeploymentArgs([], profile({ baseImageRef: 1 }))).toThrow("must be a string");
  // A tag, no digest, a short digest, capitals: refused before any change in Azure.
  for (const bad of ["ghcr.io/nquandt/sand-base:recipe-45", "ghcr.io/nquandt/sand-base", `ghcr.io/nquandt/sand-base@sha256:${"0".repeat(63)}`, `ghcr.io/Nquandt/sand-base@${digest}`, `sand-base@${digest}`, `ghcr.io/nquandt/sand-base:recipe-45@${digest} x`]) {
    expect(() => parseDeploymentArgs(["--base-image-ref", bad], profile())).toThrow("not an image by digest");
  }
});

test("parseBaseImageRef: a registry with a port and a nested repository are fine; a tag with the digest is not", () => {
  expect(parseBaseImageRef(ref)).toBe(ref);
  expect(parseBaseImageRef(`registry.example.com:5000/team/images/sand-base@${digest}`)).toBe(`registry.example.com:5000/team/images/sand-base@${digest}`);
  expect(() => parseBaseImageRef(`ghcr.io/nquandt/sand-base:recipe-45@${digest}`)).toThrow("not an image by digest");
});

test("the base image: one tag for each recipe and one for the version, in the repository sand-base", () => {
  expect(BASE_REPOSITORY).toBe("sand-base");
  expect(baseImageTags(45, "0.40.0")).toEqual(["recipe-45", "0.40.0"]);
});

test("the disk create arguments: --image with a ref, else --source of the context; the same labels", () => {
  const input = { group: "sandboxes", name: "sand-base", recipe: 45, version: "0.40.0-abc1234" };
  const labels = ["--label", "sand.recipe=45", "--label", "sand.version=0.40.0-abc1234", "-o", "json"];
  expect(diskCreateArgs({ ...input, imageRef: ref })).toEqual([
    "sandboxgroup", "disk", "create", "--group", "sandboxes", "--name", "sand-base", "--image", ref, ...labels,
  ]);
  expect(diskCreateArgs(input)).toEqual([
    "sandboxgroup", "disk", "create", "--group", "sandboxes", "--name", "sand-base", "--source", ".", ...labels,
  ]);
  // A public image: no registry credential.
  for (const flag of ["--username", "--token", "--identity", "--source"]) expect(diskCreateArgs({ ...input, imageRef: ref })).not.toContain(flag);
});

test("--stage-image with --base-image-ref: the staged disk image is made from the image, with a note", () => {
  const values = parseDeploymentArgs(["--stage-image", "sand-base-next", "--base-image-ref", ref], profile({ sandboxGroup: "sandboxes" })).values;
  const plan = stageImagePlan(values)!;
  expect(plan.name).toBe("sand-base-next");
  expect(plan.notes).toContain(`--stage-image sand-base-next: made from the image ${ref} (--base-image-ref), not built from this checkout`);
  expect(diskCreateArgs({ group: "sandboxes", name: plan.name, recipe: 45, version: "0.40.0-abc1234", imageRef: values["base-image-ref"] })).toContain(ref);
});

test("the disk image plan: build when asked, or when needed with --base-image-if-needed; else a warning", () => {
  const off = { always: false, ifNeeded: false };
  const ifNeeded = { always: false, ifNeeded: true };
  const always = { always: true, ifNeeded: false };
  const disk = (recipe?: string): { labels: Record<string, string> } => ({ labels: recipe === undefined ? {} : { "sand.recipe": recipe } });
  // The current or a newer recipe: never made again, except with --base-image.
  expect(diskImagePlan(disk("16"), 16, ifNeeded)).toMatchObject({ build: false, warning: false });
  expect(diskImagePlan(disk("17"), 16, ifNeeded)).toMatchObject({ build: false, warning: false });
  expect(diskImagePlan(disk("16"), 16, off)).toMatchObject({ build: false, warning: false });
  expect(diskImagePlan(disk("16"), 16, always).build).toBe(true);
  // An older recipe, no label, or no disk image: made with --base-image-if-needed, a warning without it.
  for (const item of [disk("15"), disk(), disk("x"), undefined]) {
    expect(diskImagePlan(item, 16, ifNeeded)).toMatchObject({ build: true, warning: false });
    expect(diskImagePlan(item, 16, off)).toMatchObject({ build: false, warning: true });
  }
  expect(diskImagePlan(disk("15"), 16, off).message).toContain("the recipe 15");
  expect(diskImagePlan(undefined, 16, off).message).toContain("no ready disk image");
});

test("the disk identity is obsolete: accepted with a warning, never an error", () => {
  expect(parseDeploymentArgs([], profile()).values["disk-identity"]).toBeUndefined();
  expect(() => parseDeploymentArgs(["--disk-identity", "system"], profile())).not.toThrow();
  expect(() => parseDeploymentArgs([], profile({ diskIdentity: "anything" }))).not.toThrow();
});

test("allowed user IDs normalize and deduplicate; an explicit JSON flag replaces the profile list", () => {
  expect(parseDeploymentArgs([], profile({ allowedUsers: [owner, owner.toLowerCase()] })).values["allowed-users"])
    .toBe(JSON.stringify([owner.toLowerCase()]));
  expect(parseDeploymentArgs(["--allowed-users", JSON.stringify([other])], profile()).values["allowed-users"])
    .toBe(JSON.stringify([other]));
});

test("admin IDs require explicit UUIDs and never inherit admission", () => {
  expect(parseDeploymentArgs([], profile()).values["admin-users"]).toBe("[]");
  expect(parseDeploymentArgs([], profile({ adminUsers: [owner, owner.toLowerCase()] })).values["admin-users"])
    .toBe(JSON.stringify([owner.toLowerCase()]));
  expect(parseDeploymentArgs(["--admin-users", JSON.stringify([other])], profile({ adminUsers: [owner] })).values["admin-users"])
    .toBe(JSON.stringify([other]));
  for (const value of [null, "*", ["*"], ["owner@example.com"], [1]]) {
    expect(() => parseDeploymentArgs([], profile({ adminUsers: value }))).toThrow();
  }
});

test("all deployment modes refuse missing, empty, malformed, wildcard, and non-UUID admission", () => {
  for (const value of [undefined, [], "*", ["*"], ["owner@example.com"], [1], [owner, null]]) {
    expect(() => parseDeploymentArgs([], JSON.stringify({ allowedUsers: value }))).toThrow();
  }
  expect(() => parseDeploymentArgs(["--allowed-users", "not json"])).toThrow();
  // Windows PowerShell 5.1 takes the inner quotes out: the message says what to do.
  expect(() => parseDeploymentArgs(["--allowed-users", `[${other}]`])).toThrow("--config profile");
  expect(() => parseDeploymentArgs(["--admin-users", `[${other}]`], profile())).toThrow("adminUsers / --admin-users is not JSON");
  expect(() => parseDeploymentArgs(["--apps-only"])).toThrow();
  expect(() => parseDeploymentArgs(["--allowed-users", "[]"], profile())).toThrow();
});

test("profiles reject unknown fields, credentials, wrong types, and invalid store/replica values", () => {
  for (const extra of [{ secret: "credential" }, { dbPassword: "credential" }, { registry: 42 }, { noWeb: "true" },
    { budgetAmount: "50" }, { minReplicas: 2 }, { store: "other" }]) {
    expect(() => parseDeploymentArgs([], profile(extra))).toThrow();
  }
  for (const text of ["[]", "null", "42", "not JSON"]) expect(() => parseDeploymentArgs([], text)).toThrow();
});

test("a profile or a flag that asks for the removed PostgreSQL store fails with the removal text", () => {
  expect(() => parseDeploymentArgs([], profile({ store: "postgres" }))).toThrow(POSTGRES_REMOVED);
  expect(() => parseDeploymentArgs(["--store", "postgres"], profile())).toThrow(POSTGRES_REMOVED);
  expect(() => parseDeploymentArgs(["--store=postgres"], profile())).toThrow(POSTGRES_REMOVED);
  expect(POSTGRES_REMOVED).toStartWith("PostgreSQL is no longer supported; Sand uses SQLite with Litestream.");
  // The flag wins over the profile, as for every option: an explicit --store sqlite deploys SQLite.
  expect(parseDeploymentArgs(["--store", "sqlite"], profile({ store: "postgres" })).values.store).toBe("sqlite");
  expect(parseDeploymentArgs([], profile()).values.store).toBe("sqlite");
});

test("the profile field store { url } selects the sqliteless store; the token is never in the profile", () => {
  const remote = parseDeploymentArgs([], profile({ store: { url: "https://db.example.test/sand/" } }));
  expect(remote.values.store).toBe("sqliteless");
  expect(remote.storeUrl).toBe("https://db.example.test/sand/");
  // No store field, or "sqlite": the file store, with no URL.
  expect(parseDeploymentArgs([], profile()).storeUrl).toBeUndefined();
  expect(parseDeploymentArgs([], profile({ store: "sqlite" })).storeUrl).toBeUndefined();
  // The flag wins over the profile: --store sqlite deploys the file store.
  const flag = parseDeploymentArgs(["--store", "sqlite"], profile({ store: { url: "https://db.example.test/sand/" } }));
  expect(flag.values.store).toBe("sqlite");
  expect(flag.storeUrl).toBeUndefined();
  // "sqliteless" with no URL, as a profile string or a flag, is refused.
  expect(() => parseDeploymentArgs([], profile({ store: "sqliteless" }))).toThrow("--store must be sqlite");
  expect(() => parseDeploymentArgs(["--store", "sqliteless"], profile())).toThrow("--store must be sqlite");
  expect(() => parseStoreUrl({ url: "https://db.example.test/sand/", token: "x" })).toThrow("the token is not in the profile; give it in the environment variable SAND_DB_TOKEN");
  expect(() => parseStoreUrl({ url: "https://db.example.test/sand/", authToken: "x" })).toThrow("SAND_DB_TOKEN");
  expect(() => parseStoreUrl({ url: "https://db.example.test/sand/", other: 1 })).toThrow('unknown field "other"');
  for (const url of ["http://db.example.test/sand/", "https://u:p@db.example.test/sand/", "https://db.example.test/sand/?a=1", "https://db.example.test/sand/#x"]) {
    expect(() => parseStoreUrl({ url })).toThrow("HTTPS URL without credentials");
  }
  for (const url of ["https://db.example.test/", "https://db.example.test/sand"]) expect(() => parseStoreUrl({ url })).toThrow('ends with "/"');
  for (const value of [null, [], { url: 42 }, { url: "not a url" }]) expect(() => parseStoreUrl(value)).toThrow();
});

test("SAND_STORE_URL gives the store.url when the profile has no store; the profile field wins", () => {
  const url = "https://db.example.test/sand/";
  const fromEnv = parseDeploymentArgs([], profile(), now, { SAND_STORE_URL: ` ${url} ` });
  expect(fromEnv.values.store).toBe("sqliteless");
  expect(fromEnv.storeUrl).toBe(url);
  expect(fromEnv.storeUrlFromEnv).toBe(true);
  // The token is required as with the profile field.
  expect(() => storeParameters(fromEnv.storeUrl, {})).toThrow("SAND_DB_TOKEN is missing or empty");
  // Empty: the file store, as without the variable.
  for (const value of ["", "  "]) {
    const none = parseDeploymentArgs([], profile(), now, { SAND_STORE_URL: value });
    expect(none).toEqual(parseDeploymentArgs([], profile(), now));
    expect(none.values.store).toBe("sqlite");
    expect(none.storeUrl).toBeUndefined();
    expect(none.storeUrlFromEnv).toBe(false);
  }
  // The profile field wins: its URL, or "sqlite" (the file store).
  const other = "https://other.example.test/sand/";
  const wins = parseDeploymentArgs([], profile({ store: { url: other } }), now, { SAND_STORE_URL: url });
  expect(wins.storeUrl).toBe(other);
  expect(wins.storeUrlFromEnv).toBe(false);
  expect(parseDeploymentArgs([], profile({ store: "sqlite" }), now, { SAND_STORE_URL: url }).storeUrl).toBeUndefined();
  // A flag --store sqlite wins over it.
  const flag = parseDeploymentArgs(["--store", "sqlite"], profile(), now, { SAND_STORE_URL: url });
  expect(flag.values.store).toBe("sqlite");
  expect(flag.storeUrl).toBeUndefined();
  expect(flag.storeUrlFromEnv).toBe(false);
  expect(() => parseDeploymentArgs([], profile(), now, { SAND_STORE_URL: "http://db.example.test/sand/" })).toThrow("SAND_STORE_URL: store.url must be an HTTPS URL");
});

test("the store parameters of the template: none for the file store; the URL and the token of SAND_DB_TOKEN otherwise", () => {
  // The file store adds no parameter: the deployment of a profile without store stays the same.
  expect(storeParameters(undefined, { SAND_DB_TOKEN: "ignored" })).toEqual({});
  expect(storeParameters("https://db.example.test/sand/", { SAND_DB_TOKEN: " secret " })).toEqual({ storeUrl: "https://db.example.test/sand/", storeToken: "secret" });
  for (const env of [{}, { SAND_DB_TOKEN: " " }]) {
    let message = "";
    try {
      storeParameters("https://db.example.test/sand/", env);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("SAND_DB_TOKEN is missing or empty");
  }
});

test("reuse requires explicit UUID API and public-client IDs and an exposed scope name", () => {
  const { values, reuse } = parseDeploymentArgs([], profile({ entraApiClientId: api.toUpperCase(), entraCliClientId: api, entraScope: "user_impersonation" }));
  expect(reuse).toBe(true);
  expect(values["entra-api-client-id"]).toBe(api);
  expect(values["entra-cli-client-id"]).toBe(api);
  expect(values["entra-scope"]).toBe("user_impersonation");
  expect(parseDeploymentArgs([], profile()).reuse).toBe(false);
  for (const extra of [{ entraApiClientId: api }, { entraCliClientId: api }, { entraScope: "user_impersonation" },
    { entraApiClientId: "Planner", entraCliClientId: api, entraScope: "user_impersonation" },
    { entraApiClientId: api, entraCliClientId: api, entraScope: `api://${api}/user_impersonation` }]) {
    expect(() => parseDeploymentArgs([], profile(extra))).toThrow();
  }
});

test("optional budget defaults to current UTC month through ten years with explicit overrides", () => {
  expect(parseDeploymentArgs([], profile(), now).budget).toBeUndefined();
  expect(parseDeploymentArgs([], profile({ budgetAmount: 50, budgetEmail: "owner@example.com" }), now).budget).toEqual({
    budgetAmount: 50, budgetEmail: "owner@example.com", budgetStartDate: "2026-11-01T00:00:00Z", budgetEndDate: "2036-11-01T00:00:00Z",
  });
  expect(parseDeploymentArgs(["--budget-amount", "75"], profile({ budgetAmount: 50, budgetEmail: "owner@example.com",
    budgetStartDate: "2026-12-01", budgetEndDate: "2027-12-31" }), now).budget).toEqual({
    budgetAmount: 75, budgetEmail: "owner@example.com", budgetStartDate: "2026-12-01T00:00:00Z", budgetEndDate: "2027-12-31T00:00:00Z",
  });
});

test("budget validates both inputs and provider date constraints before deployment", () => {
  for (const extra of [{ budgetAmount: 0 }, { budgetAmount: -1 }, { budgetAmount: 1.5 }, { budgetEmail: "invalid" },
    { budgetStartDate: "2026-10-01" }, { budgetStartDate: "2026-11-02" }, { budgetStartDate: "2027-12-01" },
    { budgetStartDate: "2026-13-01" }, { budgetEndDate: "2026-11-01" }, { budgetEndDate: "2027-02-30" }]) {
    expect(() => parseDeploymentArgs([], profile({ budgetAmount: 50, budgetEmail: "owner@example.com", ...extra }), now)).toThrow();
  }
  expect(() => parseDeploymentArgs([], profile({ budgetAmount: 50 }), now)).toThrow();
  expect(() => parseDeploymentArgs([], profile({ budgetEmail: "owner@example.com" }), now)).toThrow();
});

test("the removed github-bot flag and githubBot profile field stop the deploy with the removal text", () => {
  for (const [args, text] of [
    [[], profile({ githubBot: "/outside/bot.json" })],
    [["--github-bot", "/flag/bot.json"], profile()],
    [["--github-bot=/flag/bot.json"], undefined],
  ] as const) {
    let message = "";
    try {
      parseDeploymentArgs([...args], text);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("is removed");
    expect(message).toContain("MCP gateway");
    expect(message).toContain("docs/upgrades/");
    expect(message).not.toContain("unknown");
  }
});

const service = "77777777-7777-7777-7777-777777777777";
const person = "88888888-8888-8888-8888-888888888888";
const cli = "99999999-9999-9999-9999-999999999999";
const web = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

test("service profiles validate modes and emit caller env lists with built-in person clients", () => {
  const { values } = parseDeploymentArgs([], profile({
    services: [{ appId: service.toUpperCase(), mode: "app", name: "planner" }],
    personClients: [person.toUpperCase(), person],
    webOrigins: ["https://planner.example.test"],
  }));
  expect(JSON.parse(values.services!)).toEqual([{ appId: service, name: "planner", modes: ["app"] }]);
  expect(JSON.parse(values["person-clients"]!)).toEqual([person]);
  expect(JSON.parse(values["web-origins"]!)).toEqual(["https://planner.example.test"]);
  expect(deploymentCallerEnvironment(values, cli, web)).toEqual({
    serviceCallers: JSON.stringify([{ appId: service, name: "planner", modes: ["app"] }]),
    personClients: JSON.stringify([person, cli, web]),
    webOrigins: JSON.stringify(["https://planner.example.test"]),
  });
  expect(deploymentCallerEnvironment(parseDeploymentArgs([], profile({ services: [{ appId: service, mode: "delegated" }] })).values, cli, web).personClients)
    .toBe(JSON.stringify([cli, web]));
});

test("service profile GUIDs, modes, overlap, and browser origins are validated before deployment", () => {
  for (const extra of [
    { services: [{ appId: "not-a-guid", mode: "app" }] },
    { services: [{ appId: service, mode: "client-secret" }] },
    { services: [{ appId: service, mode: "app", name: "Bad_Name" }] },
    { personClients: ["not-a-guid"] },
    { services: [{ appId: service, mode: "app" }], personClients: [service] },
    { webOrigins: ["http://planner.example.test"] },
    { webOrigins: ["https://planner.example.test/app/"] },
  ]) expect(() => parseDeploymentArgs([], profile(extra))).toThrow();
  expect(() => parseDeploymentArgs(["--services", JSON.stringify([{ appId: service, mode: "invalid" }])], profile())).toThrow(/mode/);
});

test("a service profile may have a relay; it is checked as at the start of the control plane", () => {
  const relay = { url: "https://planner.example.test/sand-relay/", audience: "api://planner-relay", mcp: true };
  const { values } = parseDeploymentArgs([], profile({ services: [{ appId: service, mode: "app", name: "planner", relay }] }));
  expect(JSON.parse(values.services!)).toEqual([
    { appId: service, name: "planner", modes: ["app"], relay: { url: "https://planner.example.test/sand-relay", audience: "api://planner-relay", mcp: true } },
  ]);
  for (const bad of [
    { url: "http://planner.example.test", audience: "api://x" },
    { url: "https://planner.example.test/?a=1", audience: "api://x" },
    { url: "https://u:p@planner.example.test", audience: "api://x" },
    { url: "https://planner.example.test", audience: "" },
    { url: "https://planner.example.test", audience: "api://x", secret: "s" },
    "https://planner.example.test",
  ]) {
    expect(() => parseDeploymentArgs([], profile({ services: [{ appId: service, mode: "app", name: "planner", relay: bad }] }))).toThrow(/relay/);
  }
});

test("a service profile may be an agent host; it is checked as at the start of the control plane", () => {
  const { values } = parseDeploymentArgs([], profile({ services: [{ appId: service, mode: "agent-host", name: "agentplane", agentHost: { identities: ["supply-dev"] } }] }));
  expect(JSON.parse(values.services!)).toEqual([{ appId: service, name: "agentplane", modes: ["agent-host"], agentHost: { identities: ["supply-dev"] } }]);
  for (const bad of [
    { mode: "agent-host" },
    { mode: "app", agentHost: { identities: ["supply-dev"] } },
    { mode: "agent-host", agentHost: { identities: [] } },
    { mode: "agent-host", agentHost: { identities: ["*", "supply-dev"] } },
    { mode: "agent-host", agentHost: { identities: ["supply-dev"] }, relay: { url: "https://x.example.test", audience: "api://x", platform: true } },
  ]) {
    expect(() => parseDeploymentArgs([], profile({ services: [{ appId: service, name: "agentplane", ...bad }] }))).toThrow(/agentHost/);
  }
  // R-12: the host's own relay for its run tools.
  const relay = { url: "https://agentplane.example.test/v1/run-tools", audience: "api://agentplane", mcp: true };
  const withRelay = parseDeploymentArgs([], profile({ services: [{ appId: service, mode: "agent-host", name: "agentplane", agentHost: { identities: ["supply-dev"] }, relay }] }));
  expect(JSON.parse(withRelay.values.services!)[0].relay).toEqual(relay);
  // R-7: a host that also acts for people: "mode": ["agent-host", "app"]. Another list of modes is refused.
  const both = parseDeploymentArgs([], profile({ services: [{ appId: service, mode: ["agent-host", "app"], name: "agentplane", agentHost: { identities: ["supply-dev"] } }] }));
  expect(JSON.parse(both.values.services!)[0].modes).toEqual(["agent-host", "app"]);
  expect(() => parseDeploymentArgs([], profile({ services: [{ appId: service, mode: ["agent-host", "delegated"], name: "agentplane", agentHost: { identities: ["supply-dev"] } }] }))).toThrow(/mode/);
});

test("--skip-entra is off by default and requires the reuse of existing registrations", () => {
  const reuse = profile({ entraApiClientId: api, entraCliClientId: api, entraScope: "user_impersonation" });
  expect(parseDeploymentArgs([], reuse).values["skip-entra"]).toBe(false);
  expect(parseDeploymentArgs(["--skip-entra"], reuse).values["skip-entra"]).toBe(true);
  expect(() => parseDeploymentArgs(["--skip-entra"], profile())).toThrow("--skip-entra requires existing registrations");
  // --skip-entra with --identities: the deploy passes the identities and makes no Graph call (the GitHub workflow).
  expect(parseDeploymentArgs(["--skip-entra", "--identities", "/tmp/identities.json"], reuse).values.identities).toBe("/tmp/identities.json");
});

test("gateway: none, one gateway object, or the long form; mcpServers is checked against the gateways", () => {
  const gateways = (extra: Record<string, unknown>) => JSON.parse(parseDeploymentArgs([], profile(extra)).values.gateway ?? "null");
  expect(gateways({ gateway: "none" })).toEqual([]);
  expect(gateways({ gateway: { url: "https://gw.example.com/", auth: { kind: "entra", audience: "api://gw" } } })).toEqual([
    { name: "default", default: true, url: "https://gw.example.com", auth: { kind: "entra", audience: "api://gw" } },
  ]);
  expect(gateways({ gateways: [{ name: "litellm", url: "https://l.example.com", auth: { kind: "personKey", header: "x-litellm-api-key" } }] })[0].name).toBe("litellm");
  expect(() => gateways({ gateway: { url: "http://x", auth: { kind: "entra", audience: "a" } } })).toThrow("https");
  expect(() => gateways({ gateway: 5 })).toThrow('a gateway object { url, auth, ... } or "none"');

  const shared = [{ name: "corp", url: "https://c.example.com", auth: { kind: "sharedKey", header: "x-api-key" } }];
  expect(gatewayKeySecrets(parseGateways(JSON.stringify(shared)))).toEqual([{ name: "gateway-key-corp", env: "SAND_GATEWAY_KEY_CORP" }]);

  expect(parseDeploymentArgs([], profile({ gateways: shared, mcpServers: { corp: { gateway: "corp", required: true } } })).values["mcp-servers"])
    .toBe(JSON.stringify({ corp: { gateway: "corp", required: true } }));
  expect(() => parseDeploymentArgs([], profile({ gateways: shared, mcpServers: { x: { gateway: "nope" } } }))).toThrow("mcpServers");
  expect(() => parseDeploymentArgs([], profile({ mcpServers: [] }))).toThrow("mcpServers must be a JSON object");
});

test("no gateway is the default: Sand deploys no gateway, also with reused registrations", () => {
  const plain = parseDeploymentArgs([], profile());
  expect(plain.values.gateway).toBe("[]");
  expect(plain.notes).toEqual([]);
  const reuse = { entraApiClientId: api, entraCliClientId: api, entraScope: "user_impersonation" };
  const reused = parseDeploymentArgs([], profile(reuse));
  expect(reused.values.gateway).toBe("[]");
  expect(reused.notes).toEqual([]);
  expect(plannedGateways("[]")).toEqual([]);
  expect(plannedGateways(undefined)).toEqual([]);
  // The catalog can name the gateway "default" only when the profile has one.
  const gateway = { url: "https://switchboard.example.test", auth: { kind: "entra", audience: `api://${other}` } };
  expect(parseDeploymentArgs([], profile({ gateway, mcpServers: { tools: { gateway: "default", path: "/mcp/review" } } })).values["mcp-servers"]).toContain("default");
  expect(() => parseDeploymentArgs([], profile({ mcpServers: { tools: { gateway: "default" } } }))).toThrow("mcpServers");
  expect(() => parseDeploymentArgs([], profile({ gateway: "none", mcpServers: { tools: { gateway: "default" } } }))).toThrow("mcpServers");
});

test("the removed bundled gateway and switchboard settings stop the deploy with the upgrade note", () => {
  for (const [args, text] of [
    [[], profile({ gateway: "bundled" })],
    [["--gateway", "bundled"], profile()],
    [["--gateway", "bundled"], profile({ gateway: "none" })],
    [[], profile({ switchboard: { apiClientId: other } })],
    [["--switchboard", '{"minReplicas":0}'], profile()],
    [["--switchboard={}"], undefined],
  ] as const) {
    let message = "";
    try {
      parseDeploymentArgs([...args], text);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("Sand no longer deploys Switchboard");
    expect(message).toContain("nquandt/switchboard");
    expect(message).toContain("docs/upgrades/0.19.0.md");
    expect(message).not.toContain("unknown");
  }
});

test("platform status: both settings or none, and a bad key gives none", () => {
  const key = "a".repeat(64);
  const id = "b".repeat(64);
  expect(platformStatusParameters({})).toEqual({ platformStatusKey: "", platformDashboardIds: "" });
  expect(platformStatusParameters({ PLATFORM_STATUS_KEY: key.toUpperCase(), PLATFORM_DASHBOARD_IDS: ` ${id}, ` })).toEqual({
    platformStatusKey: key,
    platformDashboardIds: id,
  });
  const onlyKey = platformStatusParameters({ PLATFORM_STATUS_KEY: key });
  expect(onlyKey.platformStatusKey).toBe("");
  expect(onlyKey.warning).toContain("both needed");
  const bad = platformStatusParameters({ PLATFORM_STATUS_KEY: "secret-value", PLATFORM_DASHBOARD_IDS: id });
  expect(bad.platformStatusKey).toBe("");
  expect(bad.warning).not.toContain("secret-value");
});

test("the identity of the sandbox group: none when the Azure CLI prints nothing or null; system and user-assigned names", () => {
  expect(sandboxGroupIdentityKinds("")).toEqual([]);
  expect(sandboxGroupIdentityKinds("null")).toEqual([]);
  expect(sandboxGroupIdentityKinds(JSON.stringify({ type: "None" }))).toEqual([]);
  expect(sandboxGroupIdentityKinds(JSON.stringify({ type: "SystemAssigned", principalId: "p" }))).toEqual(["system-assigned"]);
  expect(sandboxGroupIdentityKinds(JSON.stringify({
    type: "SystemAssigned, UserAssigned",
    userAssignedIdentities: { "/subscriptions/s/resourceGroups/g/providers/Microsoft.ManagedIdentity/userAssignedIdentities/pull-id": {} },
  }))).toEqual(["system-assigned", "pull-id"]);
});

test("the relay image tag follows the content of images/relay and tools/sand-relay; the plan of the container group", () => {
  const files = Object.fromEntries(RELAY_IMAGE_FILES.map((name) => [name, readFileSync(`${import.meta.dir}/../${relayImageSource(name)}`)]));
  const tag = relayImageTag("1.6.0", files);
  expect(tag).toMatch(/^1\.6\.0-[0-9a-f]{12}$/);
  expect(relayImageTag("1.6.0", files)).toBe(tag);
  expect(relayImageTag("1.6.0", { ...files, "relay-supervise": "#!/bin/sh" })).not.toBe(tag);
  // A change of the access check of sand-relay is a new image.
  expect(relayImageTag("1.6.0", { ...files, "sand-relay/src/token.rs": "// changed" })).not.toBe(tag);
  expect(relayImageSource("sand-relay/src/token.rs")).toBe("tools/sand-relay/src/token.rs");
  expect(relayImageSource("Dockerfile")).toBe("images/relay/Dockerfile");
  expect(() => relayImageTag("1.6.0", { Dockerfile: "x" })).toThrow("images/relay/relay-supervise");
  const image = `r.azurecr.io/iroh-relay:${tag}`;
  expect(relayGroupPlan(null, image)).toBe("create");
  expect(relayGroupPlan({ image, restartPolicy: "OnFailure" }, image)).toBe("keep");
  expect(relayGroupPlan({ image: "r.azurecr.io/iroh-relay:1.6.0", restartPolicy: "OnFailure" }, image)).toBe("update");
  // The group of 0.21 and 0.22 (restart policy Always): Azure changes a restart policy only with a delete.
  expect(relayGroupPlan({ image, restartPolicy: "Always" }, image)).toBe("recreate");
  expect(relayGroupPlan({ image: "r.azurecr.io/iroh-relay:1.6.0" }, image)).toBe("recreate");
});

test("the relay deploy polls az until ACI provisioning reaches Succeeded or Failed", async () => {
  const states = ["Updating", "Repairing", "Succeeded"];
  const commands: string[][] = [];
  let clock = 0;
  const fakeAz = async (...args: string[]) => {
    commands.push(args);
    return states.shift() ?? "unexpected extra poll";
  };
  const state = await waitForRelayProvisioningState(
    () => fakeAz("container", "show", "--query", "provisioningState", "-o", "tsv"),
    { timeoutMs: 20_000, pollMs: 5_000, now: () => clock, sleep: async (ms) => { clock += ms; } },
  );
  expect(state).toBe("Succeeded");
  expect(commands).toHaveLength(3);
  expect(commands[0]).toEqual(["container", "show", "--query", "provisioningState", "-o", "tsv"]);
  expect(clock).toBe(10_000);

  expect(await waitForRelayProvisioningState(async () => "Failed", { now: () => clock, sleep: async () => {} })).toBe("Failed");
});

test("the relay deploy wait times out with the last ACI state", async () => {
  let clock = 0;
  let polls = 0;
  const fakeAz = async (..._args: string[]) => (polls += 1, "Creating");
  await expect(waitForRelayProvisioningState(
    () => fakeAz("container", "show", "--query", "provisioningState", "-o", "tsv"),
    { timeoutMs: 10_000, pollMs: 6_000, now: () => clock, sleep: async (ms) => { clock += ms; } },
  )).rejects.toThrow('last state: Creating');
  expect(clock).toBe(10_000);
  expect(polls).toBe(3);
});

test("the profile key feeds: a valid catalog becomes the JSON text of SAND_FEEDS; a bad one stops the deploy", () => {
  const feeds = { nuget: { kind: "nuget", url: "https://api.nuget.org/v3/index.json", public: true, default: true } };
  const { values } = parseDeploymentArgs([], profile({ feeds }));
  expect(JSON.parse(values.feeds!)).toEqual(feeds);
  expect(parseDeploymentArgs([], profile()).values.feeds).toBeUndefined();
  expect(parseDeploymentArgs([], profile({ feedsIdentity: true })).values["feeds-identity"]).toBe(true);
  expect(parseDeploymentArgs([], profile()).values["feeds-identity"]).toBe(false);
  expect(() => parseDeploymentArgs([], profile({ feeds: [] }))).toThrow("feeds must be a JSON object");
  expect(() => parseDeploymentArgs([], profile({ feeds: { nuget: { kind: "nuget", url: "http://x.test/" } } }))).toThrow("SAND_FEEDS is not valid");
});

test("githubOidcLoginAvailable: only with the four variables of an OIDC workflow login", () => {
  const all = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/token?x=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t", SAND_LOGIN_CLIENT_ID: "c", SAND_LOGIN_TENANT_ID: "d" };
  expect(githubOidcLoginAvailable(all)).toBe(true);
  expect(githubOidcLoginAvailable({})).toBe(false);
  for (const name of Object.keys(all)) expect(githubOidcLoginAvailable({ ...all, [name]: undefined })).toBe(false);
  expect(githubOidcLoginAvailable({ ...all, SAND_LOGIN_TENANT_ID: "" })).toBe(false);
});

test("freshLogin: a login at the first call, then again only when the last one is 4 minutes old", async () => {
  let clock = 1_000_000;
  let logins = 0;
  const ensure = freshLogin({ enabled: true, now: () => clock, relogin: async () => (logins += 1, true) });
  await ensure();
  expect(logins).toBe(1);
  clock += LOGIN_MAX_AGE_MS - 1;
  await ensure();
  expect(logins).toBe(1);
  clock += 1;
  await ensure();
  expect(logins).toBe(2);
  // The 0.27.0 release run: a 10-minute upload, then the feed IDs, the disk images and the service.
  clock += 10 * 60_000;
  await ensure();
  await ensure();
  await ensure();
  expect(logins).toBe(3);
  expect(LOGIN_MAX_AGE_MS).toBeLessThan(5 * 60_000);
});

test("freshLogin: a failed login is not counted, so the next call tries again", async () => {
  let clock = 0;
  const results = [false, true];
  let calls = 0;
  const ensure = freshLogin({ enabled: true, now: () => clock, maxAgeMs: 100, relogin: async () => results[calls++] ?? true });
  await ensure();
  expect(calls).toBe(1);
  clock += 1;
  await ensure();
  expect(calls).toBe(2);
  clock += 50;
  await ensure();
  expect(calls).toBe(2);
});

test("freshLogin: a no-op outside GitHub Actions", async () => {
  let clock = 0;
  let logins = 0;
  const ensure = freshLogin({ enabled: false, now: () => clock, relogin: async () => (logins += 1, true) });
  await ensure();
  clock += 60 * 60_000;
  await ensure();
  expect(logins).toBe(0);
});

test("tarExtractCall gives tar only relative names (GNU tar of Git for Windows reads C:... as a remote host)", () => {
  const parent = tmpdir();
  const dir = join(parent, "sand-base-abc");
  const call = tarExtractCall(`${dir}.tar`, dir);
  expect(call).toEqual({ cwd: parent, args: ["tar", "-xf", "sand-base-abc.tar", "-C", "sand-base-abc"] });
  for (const arg of call.args) {
    expect(arg).not.toMatch(/^[A-Za-z]:/);
    expect(arg).not.toMatch(/^[\/]/);
    expect(arg).not.toContain(":");
  }
  expect(() => tarExtractCall(join(parent, "elsewhere", "x.tar"), dir)).toThrow("is not next to");
});

test("tarExtractCall unpacks an archive with the tar in PATH", async () => {
  const parent = mkdtempSync(join(tmpdir(), "sand-tar-test-"));
  try {
    mkdirSync(join(parent, "src"));
    writeFileSync(join(parent, "src", "hello.txt"), "hello");
    await Bun.$`tar -cf base.tar -C src hello.txt`.cwd(parent).quiet();
    const dir = join(parent, "base");
    mkdirSync(dir);
    const call = tarExtractCall(join(parent, "base.tar"), dir);
    await Bun.$`${call.args}`.cwd(call.cwd).quiet();
    expect(readFileSync(join(dir, "hello.txt"), "utf8")).toBe("hello");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("the registry is lower case: a GitHub owner name can have capitals, a registry name cannot", () => {
  expect(parseDeploymentArgs(["--registry", "ghcr.io/Contoso"], profile()).values.registry).toBe("ghcr.io/contoso");
  expect(parseDeploymentArgs([], profile({ registry: "ghcr.io/Contoso" })).values.registry).toBe("ghcr.io/contoso");
});
