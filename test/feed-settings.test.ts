import { expect, test } from "bun:test";
import type { FeedView, SandboxFeeds } from "../src/contract/feeds.ts";
import { SandError } from "../src/contract/types.ts";
import { NPMRC_PATH, NUGET_CONFIG_PATH, npmrc, nugetConfig } from "../src/client/feed-settings.ts";
import { connectSandbox, type ControlApi, type SandboxFiles } from "../src/client/gateway.ts";
import { HANDOFF_HINT } from "../src/client/handoff.ts";

/** Slice 5 of the package feeds (docs/package-feeds.md, section 4.4): the client settings, with no credential. */

const work: FeedView = {
  name: "work", kind: "nuget", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/internal/nuget/v3/index.json",
  credential: { owner: "person", source: "azure-devops" }, rules: [], egressHosts: [], configure: true,
};
const npmWork: FeedView = {
  name: "work-npm", kind: "npm", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/internal/npm/registry/",
  credential: { owner: "person", source: "azure-devops" }, rules: [], egressHosts: [], configure: true,
};
const npmScoped: FeedView = { ...npmWork, name: "scoped", scopes: ["@contoso", "@tools"] };
const npmjs: FeedView = { name: "npmjs", kind: "npm", url: "https://registry.npmjs.org/", credential: { owner: "public" }, rules: [], egressHosts: [], configure: true };

test("nugetConfig: a new file, an existing file, an update in place, and the removal of the block", () => {
  const made = nugetConfig("", [work, { ...work, name: "a&b", configure: false }])!;
  expect(made).toBe(
    '<?xml version="1.0" encoding="utf-8"?>\n<configuration>\n  <packageSources>\n' +
      "    <!-- sand:feeds:begin -->\n" +
      `    <add key="work" value="${work.url}" protocolVersion="3" />\n` +
      "    <!-- sand:feeds:end -->\n  </packageSources>\n</configuration>\n",
  );
  // The same feeds again: no change.
  expect(nugetConfig(made, [work])).toBeNull();
  // The file of the user keeps its sources; the block goes before </packageSources>.
  const own = '<?xml version="1.0"?>\n<configuration>\n  <packageSources>\n    <add key="mine" value="https://example.test/index.json" />\n  </packageSources>\n</configuration>\n';
  const merged = nugetConfig(own, [{ ...work, name: 'x"<y' }])!;
  expect(merged).toContain('    <add key="mine" value="https://example.test/index.json" />\n    <!-- sand:feeds:begin -->\n');
  expect(merged).toContain('<add key="x&quot;&lt;y"');
  // An update replaces the block only.
  const updated = nugetConfig(merged, [work])!;
  expect(updated).toBe(own.replace("  </packageSources>", `    <!-- sand:feeds:begin -->\n    <add key="work" value="${work.url}" protocolVersion="3" />\n    <!-- sand:feeds:end -->\n  </packageSources>`));
  // No feed to configure: the block goes, the rest stays; a file with no block is not touched.
  expect(nugetConfig(updated, [])).toBe(own);
  expect(nugetConfig(own, [])).toBeNull();
  expect(nugetConfig("", [])).toBeNull();
  // No packageSources: Sand adds its own. An empty element or no </configuration>: Sand leaves the file.
  expect(nugetConfig("<configuration>\n</configuration>\n", [work])).toContain("<configuration>\n  <packageSources>\n    <!-- sand:feeds:begin -->");
  expect(nugetConfig("<configuration><packageSources /></configuration>", [work])).toBeNull();
  expect(nugetConfig("not xml", [work])).toBeNull();
  expect(made).not.toContain("ClearTextPassword");
});

test("npmrc: the registry, the scopes, audit=false for a feed with a credential, and the rest of the file stays", () => {
  expect(npmrc("", [npmWork])).toBe(`# sand:feeds:begin\nregistry=${npmWork.url}\naudit=false\n# sand:feeds:end\n`);
  expect(npmrc("", [npmScoped, npmjs])).toBe(`# sand:feeds:begin\n@contoso:registry=${npmWork.url}\n@tools:registry=${npmWork.url}\nregistry=https://registry.npmjs.org/\n# sand:feeds:end\n`);
  // Only the first feed with no scope is the registry.
  expect(npmrc("", [npmjs, npmWork])).toBe("# sand:feeds:begin\nregistry=https://registry.npmjs.org/\n# sand:feeds:end\n");
  const own = "save-exact=true";
  const merged = npmrc(own, [npmWork])!;
  expect(merged).toBe(`save-exact=true\n# sand:feeds:begin\nregistry=${npmWork.url}\naudit=false\n# sand:feeds:end\n`);
  expect(npmrc(merged, [npmWork])).toBeNull();
  expect(npmrc(merged, [])).toBe("save-exact=true\n");
  expect(npmrc(own, [{ ...npmWork, configure: false }, work])).toBeNull();
  expect(merged).not.toMatch(/_authToken|_password|_auth=/);
});

class Files implements SandboxFiles {
  files = new Map<string, string>();
  async putFile(_name: string, path: string, data: Uint8Array) {
    this.files.set(path, new TextDecoder().decode(data));
  }
  async getFile(_name: string, path: string) {
    const file = this.files.get(path);
    if (file === undefined) throw new SandError("not_found", `no file "${path}"`);
    return new TextEncoder().encode(file);
  }
}

function control(feeds: SandboxFeeds | Error | null): ControlApi {
  return {
    url: "https://control.test",
    async logins() {
      return [];
    },
    async sandboxToken() {
      return "sbt_x";
    },
    async sandboxAccess() {
      return { identity: null, credentialsOutside: false };
    },
    async revokeSandbox() {
      return 1;
    },
    ...(feeds === null
      ? {}
      : {
          async sandboxFeeds() {
            if (feeds instanceof Error) throw feeds;
            return feeds;
          },
        }),
  };
}

test("connectSandbox writes the feed settings of the sandbox, and the hint says never to look for a token", async () => {
  const files = new Files();
  files.files.set(NPMRC_PATH, "fund=false\n");
  await connectSandbox(files, control({ selection: { names: [], defaults: true }, feeds: [work, npmWork], leftOut: [], policy: null }), { id: "sb1", name: "demo" });
  expect(files.files.get(NUGET_CONFIG_PATH)).toContain(`value="${work.url}"`);
  expect(files.files.get(NPMRC_PATH)).toBe(`fund=false\n# sand:feeds:begin\nregistry=${npmWork.url}\naudit=false\n# sand:feeds:end\n`);
  for (const text of files.files.values()) expect(text).not.toContain("sbt_x\n_authToken");
  expect(HANDOFF_HINT).toContain("Never look for a token or a PAT");
  // The feeds are gone: the blocks go.
  await connectSandbox(files, control({ selection: { names: [], defaults: false }, feeds: [], leftOut: [], policy: null }), { id: "sb1", name: "demo" });
  expect(files.files.get(NPMRC_PATH)).toBe("fund=false\n");
  expect(files.files.get(NUGET_CONFIG_PATH)).toBe('<?xml version="1.0" encoding="utf-8"?>\n<configuration>\n  <packageSources>\n  </packageSources>\n</configuration>\n');
});

test("configure is off by default: a feed with no configure gets no settings file", async () => {
  const { parseFeedCatalog, feedViews, effectiveFeeds } = await import("../src/control/feeds.ts");
  const catalog = parseFeedCatalog(JSON.stringify({
    work: { kind: "nuget", url: work.url, credential: { person: "azure-devops" } },
    "work-npm": { kind: "npm", url: npmWork.url, credential: { person: "azure-devops" } },
    npmjs: { kind: "npm", url: "https://registry.npmjs.org/", public: true, default: true },
  }));
  const views = feedViews(effectiveFeeds(catalog, null, { agent: null, cloud: true }, null).feeds);
  expect(views.map((view) => [view.name, view.configure])).toEqual([["work", false], ["work-npm", false], ["npmjs", false]]);
  const files = new Files();
  await connectSandbox(files, control({ selection: { names: [], defaults: true }, feeds: views, leftOut: [], policy: null }), { id: "sb1", name: "demo" });
  expect(files.files.has(NUGET_CONFIG_PATH)).toBe(false);
  expect(files.files.has(NPMRC_PATH)).toBe(false);
  expect(HANDOFF_HINT).toContain("use the project's own feed settings");
});

test("connectSandbox with a control plane before the feeds (404) or with no feed route writes no feed settings", async () => {
  for (const answer of [new SandError("not_found", "no such path"), null]) {
    const files = new Files();
    await connectSandbox(files, control(answer), { id: "sb1", name: "demo" });
    expect(files.files.has(NUGET_CONFIG_PATH)).toBe(false);
    expect(files.files.has(NPMRC_PATH)).toBe(false);
  }
  await expect(connectSandbox(new Files(), control(new SandError("backend", "the control plane failed")), { id: "sb1", name: "demo" })).rejects.toThrow("the control plane failed");
});

test("a cloud sandbox that the control plane prepares gets the feed settings", async () => {
  const { FakeBackend } = await import("../src/backends/fake.ts");
  const { AzureDevOpsHost } = await import("../src/control/azure-devops.ts");
  const { parseFeedCatalog } = await import("../src/control/feeds.ts");
  const { IdentityError } = await import("../src/control/identity.ts");
  const { AesSealer } = await import("../src/control/seal.ts");
  const { ControlPlane } = await import("../src/control/service.ts");
  const { SqliteStore } = await import("../src/control/store.ts");
  const cloud = new FakeBackend({ kind: "azure", requestRules: true });
  const store = new SqliteStore();
  const service = new ControlPlane({
    store, allowedUsers: new Set(["id-alice"]), sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [],
    verifier: {
      async verify(token) {
        if (token !== "alice") throw new IdentityError("the token is not valid");
        return { id: "id-alice", tenant: "t", login: "alice@example.test" };
      },
    },
    cloud, cloudImage: "sand-base", cloudLocation: "testregion", plainRules: true,
    gitHosts: [new AzureDevOpsHost({ tenantId: "t", clientId: "c", assertion: async () => "unused", organizations: ["contoso"] })],
    feeds: parseFeedCatalog(JSON.stringify({
      work: { kind: "nuget", url: work.url, credential: { person: "azure-devops" }, configure: true, default: true },
      npmjs: { kind: "npm", url: "https://registry.npmjs.org/", public: true, configure: true, default: true },
    })),
  });
  const answer = await service.fetch(new Request("https://control.test/v1/sandboxes", {
    method: "POST", headers: { authorization: "Bearer alice", "content-type": "application/json" }, body: JSON.stringify({ name: "web", prepare: true }),
  }));
  expect(answer.status).toBe(201);
  const id = ((await answer.json()) as { sandbox: { sandboxId: string } }).sandbox.sandboxId;
  const entry = (await store.getSandbox("id-alice", id))!;
  const placement = { backend: "azure", ref: entry.cloud!.ref, generation: entry.cloud!.generation };
  const read = async (path: string) => new TextDecoder().decode(await cloud.getFile(placement as never, path));
  expect(await read(NUGET_CONFIG_PATH)).toContain(`<add key="work" value="${work.url}" protocolVersion="3" />`);
  expect(await read(NPMRC_PATH)).toBe("# sand:feeds:begin\nregistry=https://registry.npmjs.org/\n# sand:feeds:end\n");
});
