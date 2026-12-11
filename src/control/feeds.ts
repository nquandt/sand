/**
 * The feed catalog of the deployment (SAND_FEEDS, deploy key `feeds`) and the effective set of a sandbox
 * (docs/package-feeds.md, sections 5.1 and 5.2). A feed is a credentialed route: an egress rule (host, path prefix,
 * every method; the control plane forwards GET and HEAD) and a credential source. A public feed has no route: only egress hosts.
 *
 * The catalog holds no secret. The control plane does not start if an entry is not valid, or if two entries match the
 * same host and path.
 */
import {
  type CatalogFeedView,
  FEED_KINDS,
  FEED_NAME,
  type FeedCredentialUse,
  type FeedKind,
  type FeedLeftOut,
  type FeedSelection,
  type FeedView,
} from "../contract/feeds.ts";

/** The source of the person's credential of a feed. */
export type PersonFeedSource = "azure-devops";
/** A Key Vault secret and the user name of the Basic form. */
export interface FeedSecret {
  secret: string;
  username?: string;
}
/** The source of the credential of an agent sandbox (cloud only). */
export type AgentFeedSource = { managedIdentity: string } | FeedSecret;

export interface FeedEntry {
  name: string;
  kind: FeedKind;
  /** The real URL that clients use. */
  url: string;
  /** The host of `url`, in lower case. */
  host: string;
  /** The path prefixes of the route: the prefix of `url`, then `paths`. Each starts and ends with "/". */
  prefixes: string[];
  /** The hosts that the egress lets out in the modes "deny" and "allow-list" (no route): the known hosts of the feed service, then `contentHosts`. */
  contentHosts: string[];
  credential: { person?: PersonFeedSource; agent?: AgentFeedSource; shared?: FeedSecret } | null;
  form: "bearer" | "basic";
  public: boolean;
  default: boolean;
  configure: boolean;
  /** npm only: the scopes of `@<scope>:registry=` (section 4.4). */
  scopes: string[];
}

export type FeedCatalog = Map<string, FeedEntry>;

/**
 * The content hosts of the known feed services (docs/package-feeds.md, section 1, validation of 2026-12-09). A download
 * is a redirect to a signed URL on these hosts. The value is fixed by the host of the feed, not by its kind.
 */
export const KNOWN_CONTENT_HOSTS: Readonly<Record<string, readonly string[]>> = {
  "pkgs.dev.azure.com": ["*.blob.core.windows.net"],
  "api.nuget.org": ["globalcdn.nuget.org"],
  "pypi.org": ["files.pythonhosted.org"],
  "nuget.pkg.github.com": ["nugetregistryv2prod.blob.core.windows.net"],
  "npm.pkg.github.com": ["pkg-npm.githubusercontent.com"],
  // The blobs: a redirect to CloudFront, then to S3 (seen 2026-12-10 by the BuildKit job of CI).
  "registry-1.docker.io": ["auth.docker.io", "production.cloudfront.docker.com", "docker-images-prod.s3.dualstack.us-east-1.amazonaws.com"],
  "ghcr.io": ["pkg-containers.githubusercontent.com"],
};

/** The hosts of Azure Artifacts: the only hosts that get the person's Azure DevOps login. */
export function isAzureArtifactsHost(host: string): boolean {
  return host === "pkgs.dev.azure.com" || /^[a-z0-9][a-z0-9-]{0,61}\.pkgs\.visualstudio\.com$/.test(host);
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A Key Vault secret name. */
const SECRET_NAME = /^[0-9A-Za-z-]{1,127}$/;
/** A host name. */
const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** An npm scope. */
const NPM_SCOPE = /^@[a-z0-9-~][a-z0-9-._~]{0,213}$/;
const ENTRY_KEYS = new Set(["kind", "url", "paths", "credential", "form", "public", "default", "configure", "scopes", "contentHosts"]);

class CatalogError extends Error {}

function fail(text: string): never {
  throw new CatalogError(`SAND_FEEDS is not valid: ${text}`);
}

/** True if the value is a host name or "*.<domain>" with at least two labels. */
export function isEgressHost(value: string): boolean {
  return value.startsWith("*.") ? HOST.test(value.slice(2)) : HOST.test(value);
}

/** A path prefix of `paths`: starts and ends with "/", with no "*", "?", "#", "%", "\\" and no dot segment. */
function isPrefix(value: string): boolean {
  return (
    value.startsWith("/") && value.endsWith("/") && value.length <= 400 && !/[*?#%\\\s]/.test(value) &&
    !value.split("/").some((part) => part === "." || part === "..")
  );
}

/**
 * The path prefix of the route of a feed URL. Azure Artifacts: the path up to the protocol part
 * (`/<org>/<project>/_packaging/<feed>/nuget/`), so NuGet and npm on one feed have their own prefixes. A NuGet service
 * index (`.../index.json`): its folder. Else the path of the URL, which must end with "/".
 */
export function routePrefix(kind: FeedKind, url: URL): string {
  const path = url.pathname;
  const packaging = /^(\/(?:[^/]+\/)*?_packaging\/[^/]+\/)(nuget|npm|pypi|maven)\//i.exec(path);
  if (packaging) return `${packaging[1]}${packaging[2]}/`;
  if (kind === "nuget" && path.endsWith(".json")) return path.slice(0, path.lastIndexOf("/") + 1);
  return path.endsWith("/") ? path : `${path}/`;
}

/** Parse SAND_FEEDS. Throws with a message for the operator. An empty value is an empty catalog. */
export function parseFeedCatalog(text: string | undefined): FeedCatalog {
  const catalog: FeedCatalog = new Map();
  if (text === undefined || text.trim() === "") return catalog;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    fail("it is not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("it must be a JSON object, name to entry");
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    catalog.set(name, parseEntry(name, raw));
  }
  checkOverlap(catalog);
  return catalog;
}

function parseEntry(name: string, raw: unknown): FeedEntry {
  if (!FEED_NAME.test(name)) fail(`the feed name "${name}" (a-z, 0-9 and -, start with a letter, at most 40)`);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(`the feed "${name}" must be an object`);
  const entry = raw as Record<string, unknown>;
  for (const key of Object.keys(entry)) if (!ENTRY_KEYS.has(key)) fail(`the feed "${name}" has the unknown key "${key}"`);
  const kind = entry.kind;
  if (typeof kind !== "string" || !(FEED_KINDS as readonly string[]).includes(kind)) fail(`"kind" of "${name}" must be one of ${FEED_KINDS.join(", ")}`);
  let url: URL;
  try {
    url = new URL(String(entry.url));
  } catch {
    fail(`"url" of "${name}" is not a URL`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || typeof entry.url !== "string") {
    fail(`"url" of "${name}" must be an https URL with no user, port, query or fragment`);
  }
  const host = url.hostname.toLowerCase();
  if (!HOST.test(host)) fail(`"url" of "${name}" must have a host name`);
  for (const key of ["public", "default", "configure"] as const) {
    if (entry[key] !== undefined && typeof entry[key] !== "boolean") fail(`"${key}" of "${name}" must be true or false`);
  }
  const isPublic = entry.public === true;
  const paths = entry.paths === undefined ? [] : entry.paths;
  if (!Array.isArray(paths) || paths.length > 10 || !paths.every((path) => typeof path === "string" && isPrefix(path))) {
    fail(`"paths" of "${name}" must be a list of at most 10 path prefixes that start and end with "/"`);
  }
  const prefixes = [...new Set([routePrefix(kind as FeedKind, url), ...(paths as string[])])];
  const extra = entry.contentHosts === undefined ? [] : entry.contentHosts;
  if (!Array.isArray(extra) || extra.length > 20 || !extra.every((item) => typeof item === "string" && isEgressHost(item))) {
    fail(`"contentHosts" of "${name}" must be a list of at most 20 host names or "*.<domain>"`);
  }
  const contentHosts = [...new Set([...(KNOWN_CONTENT_HOSTS[host] ?? []), ...(extra as string[]).map((item) => item.toLowerCase())])];
  const scopes = entry.scopes === undefined ? [] : entry.scopes;
  if (entry.scopes !== undefined && kind !== "npm") fail(`"scopes" of "${name}" is only for the kind npm`);
  if (!Array.isArray(scopes) || scopes.length > 20 || !scopes.every((scope) => typeof scope === "string" && NPM_SCOPE.test(scope))) {
    fail(`"scopes" of "${name}" must be a list of npm scopes, for example ["@contoso"]`);
  }
  if (entry.form !== undefined && entry.form !== "bearer" && entry.form !== "basic") fail(`"form" of "${name}" must be "bearer" or "basic"`);
  let credential: FeedEntry["credential"] = null;
  if (isPublic) {
    if (entry.credential !== undefined || entry.form !== undefined) fail(`the public feed "${name}" has no "credential" and no "form"`);
  } else {
    credential = parseCredential(name, entry.credential, host);
    if (kind === "oci") fail(`the feed "${name}": an oci feed with a credential is not built yet (docs/package-feeds.md, slice 4); use "public": true`);
  }
  return {
    name,
    kind: kind as FeedKind,
    url: url.href,
    host,
    prefixes,
    contentHosts,
    credential,
    form: entry.form === "basic" ? "basic" : "bearer",
    public: isPublic,
    default: entry.default === true,
    configure: entry.configure === true,
    scopes: scopes as string[],
  };
}

function parseSecret(name: string, label: string, value: unknown): FeedSecret {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${label} of "${name}" must be { "secret": "<Key Vault secret name>", "username": "..." }`);
  const { secret, username, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) fail(`${label} of "${name}" has the unknown key "${Object.keys(rest)[0]}"`);
  if (typeof secret !== "string" || !SECRET_NAME.test(secret)) fail(`${label}.secret of "${name}" must be a Key Vault secret name`);
  if (username !== undefined && (typeof username !== "string" || username.length < 1 || username.length > 100 || username.includes(":"))) {
    fail(`${label}.username of "${name}" must be a text of 1 to 100 characters with no ":"`);
  }
  return { secret, ...(username !== undefined ? { username: username as string } : {}) };
}

function parseCredential(name: string, value: unknown, host: string): NonNullable<FeedEntry["credential"]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`the feed "${name}" needs "credential" (or "public": true)`);
  const { person, agent, shared, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) fail(`"credential" of "${name}" has the unknown key "${Object.keys(rest)[0]}"`);
  const out: NonNullable<FeedEntry["credential"]> = {};
  if (person !== undefined) {
    if (person === "entra") fail(`"credential.person" of "${name}": "entra" is not built yet (docs/package-feeds.md, slice 6)`);
    if (person !== "azure-devops") fail(`"credential.person" of "${name}" must be "azure-devops"`);
    // The person's Azure DevOps token goes only to an Azure Artifacts host.
    if (!isAzureArtifactsHost(host)) fail(`"credential.person" of "${name}": "azure-devops" is only for an Azure Artifacts host (pkgs.dev.azure.com)`);
    out.person = person;
  }
  if (agent !== undefined) {
    if (typeof agent !== "object" || agent === null || Array.isArray(agent)) fail(`"credential.agent" of "${name}" must be an object`);
    const fields = agent as Record<string, unknown>;
    if ("githubApp" in fields) fail(`"credential.agent" of "${name}": "githubApp" is not built yet (docs/package-feeds.md, slice 6)`);
    if ("managedIdentity" in fields) {
      const { managedIdentity, ...more } = fields;
      if (Object.keys(more).length > 0) fail(`"credential.agent" of "${name}" has the unknown key "${Object.keys(more)[0]}"`);
      if (typeof managedIdentity !== "string" || !GUID.test(managedIdentity)) fail(`"credential.agent.managedIdentity" of "${name}" must be a client ID`);
      // A managed identity gets a token for Azure DevOps: only for an Azure Artifacts host.
      if (!isAzureArtifactsHost(host)) fail(`"credential.agent.managedIdentity" of "${name}" is only for an Azure Artifacts host (pkgs.dev.azure.com)`);
      out.agent = { managedIdentity: managedIdentity.toLowerCase() };
    } else {
      out.agent = parseSecret(name, '"credential.agent"', agent);
    }
  }
  if (shared !== undefined) out.shared = parseSecret(name, '"credential.shared"', shared);
  if (!out.person && !out.agent && !out.shared) fail(`"credential" of "${name}" needs "person", "agent" or "shared"`);
  return out;
}

/** Two entries must not match the same host and path: no prefix of one may start with a prefix of the other. */
function checkOverlap(catalog: FeedCatalog): void {
  const entries = [...catalog.values()];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i]!;
      const b = entries[j]!;
      if (a.host !== b.host) continue;
      for (const pa of a.prefixes) {
        for (const pb of b.prefixes) {
          const x = pa.toLowerCase();
          const y = pb.toLowerCase();
          if (x.startsWith(y) || y.startsWith(x)) fail(`the feeds "${a.name}" and "${b.name}" match the same host and path (${a.host}${x.length < y.length ? pa : pb})`);
        }
      }
    }
  }
}

/** The names in `identities[].feeds` of SAND_IDENTITIES that the catalog does not have. */
export function unknownIdentityFeeds(catalog: FeedCatalog, identities: { name: string; feeds?: string[] }[]): string[] {
  return identities.flatMap((identity) => (identity.feeds ?? []).filter((feed) => !catalog.has(feed)).map((feed) => `"${feed}" of the identity "${identity.name}"`));
}

/** The catalog for `GET /v1/feeds`: no secret name, no client ID. */
export function catalogView(catalog: FeedCatalog): CatalogFeedView[] {
  return [...catalog.values()].map((entry) => ({
    name: entry.name,
    kind: entry.kind,
    url: entry.url,
    public: entry.public,
    default: entry.default,
    configure: entry.configure,
    credentials: (["person", "agent", "shared"] as const).filter((owner) => entry.credential?.[owner] !== undefined),
  }));
}

/**
 * The selection of a sandbox with none recorded: the public feeds with `default: true`. Deprecated since 0.25.0, removed in a future release
 * (docs/package-feeds.md, section 5.2): the selection affects only public feeds.
 */
export const DEFAULT_SELECTION: FeedSelection = { names: [], defaults: true };

/** The names of a selection that the catalog does not have. */
export function unknownFeeds(catalog: FeedCatalog, selection: FeedSelection): string[] {
  return selection.names.filter((name) => !catalog.has(name));
}

/** The sandbox for the effective set. */
export interface FeedOwner {
  /** Null: a person's sandbox. Else the agent identity of an agent sandbox and its `feeds` (absent: none). */
  agent: { identity: string; feeds?: string[] } | null;
  /** True: the sandbox is on the cloud backend of the control plane. An agent credential serves only such a sandbox. */
  cloud: boolean;
}

export interface EffectiveFeed {
  entry: FeedEntry;
  credential: FeedCredentialUse;
}

/**
 * The effective set of a sandbox (docs/package-feeds.md, section 5.2). Each level only narrows.
 *
 * - A feed with a credential: every such feed of the catalog whose credential the owner of the work can use. A
 *   person's sandbox uses `person`, else `shared`, never `agent`. An agent sandbox gets only the feeds that its identity
 *   names in `identities[].feeds`, with `agent` (cloud only), else `shared`. There is no selection: the feed only
 *   makes authentication possible, and the project names the feed in its own client settings.
 * - A public feed (no credential, egress hosts only): the feeds with `default: true`. The deprecated selection (0.24.0:
 *   the profile's `feeds`, `--feed`, `--no-default-feeds`) still adds or removes public feeds for one release, and has
 *   no effect on the feeds with a credential.
 * - Then the policy of the session narrows both (`[]`: none; null: no limit).
 */
export function effectiveFeeds(
  catalog: FeedCatalog,
  selection: FeedSelection | null | undefined,
  owner: FeedOwner,
  policy: string[] | null | undefined,
  /** Why this control plane cannot serve a credential for the sandbox, or null: it can. */
  unserved: (credential: Exclude<FeedCredentialUse, { owner: "public" }>) => string | null = () => null,
): { feeds: EffectiveFeed[]; leftOut: FeedLeftOut[] } {
  const chosen = selection ?? DEFAULT_SELECTION;
  const feeds: EffectiveFeed[] = [];
  const leftOut: FeedLeftOut[] = [];
  const add = (entry: FeedEntry, credential: Exclude<FeedCredentialUse, { owner: "public" }>) => {
    const reason = unserved(credential);
    if (reason === null) feeds.push({ entry, credential });
    else leftOut.push({ name: entry.name, reason });
  };
  // A name of the deprecated selection that the catalog does not have (a catalog can change after the create).
  for (const name of chosen.names) if (!catalog.has(name)) leftOut.push({ name, reason: "not in the catalog of the deployment" });
  for (const entry of catalog.values()) {
    const name = entry.name;
    if (entry.public) {
      // A public feed opens egress hosts only: `default: true`, or (deprecated) the selection.
      if (!((chosen.defaults && entry.default) || chosen.names.includes(name))) continue;
      if (policy && !policy.includes(name)) leftOut.push({ name, reason: "the policy of the session does not name it" });
      else feeds.push({ entry, credential: { owner: "public" } });
      continue;
    }
    const credential = entry.credential!;
    if (!owner.agent) {
      if (!credential.person && !credential.shared) {
        leftOut.push({ name, reason: "the feed has no credential for a person's sandbox" });
        continue;
      }
    } else if (!(owner.agent.feeds ?? []).includes(name)) {
      leftOut.push({ name, reason: `the identity "${owner.agent.identity}" does not name it in "feeds"` });
      continue;
    }
    if (policy && !policy.includes(name)) {
      leftOut.push({ name, reason: "the policy of the session does not name it" });
      continue;
    }
    if (!owner.agent) {
      if (credential.person) add(entry, { owner: "person", source: credential.person });
      else add(entry, { owner: "shared", source: "secret" });
    } else if (credential.agent && owner.cloud) {
      add(entry, { owner: "agent", source: "managedIdentity" in credential.agent ? "managedIdentity" : "secret" });
    } else if (credential.shared) {
      add(entry, { owner: "shared", source: "secret" });
    } else {
      leftOut.push({ name, reason: credential.agent ? "an agent credential serves only a sandbox on the cloud backend" : "the feed has no credential for an agent sandbox" });
    }
  }
  return { feeds, leftOut };
}

/**
 * The hosts that the egress lets out for the effective set, in the modes "deny" and "allow-list": the host and the
 * content hosts of each public feed, and the content hosts of each feed with a route (its host has the rules).
 */
export function feedEgressHosts(feeds: EffectiveFeed[]): string[] {
  return [...new Set(feeds.flatMap((feed) => egressHostsOf(feed)))];
}

function egressHostsOf(feed: EffectiveFeed): string[] {
  return feed.credential.owner === "public" ? [feed.entry.host, ...feed.entry.contentHosts] : [...feed.entry.contentHosts];
}

/**
 * The methods that the control plane forwards on a feed route: read only (docs/package-feeds.md, section 4.1). The
 * egress rule sends every method to the control plane, which answers the others itself (`405`, audited).
 */
export const FEED_METHODS = ["GET", "HEAD"] as const;

/**
 * The methods that the control plane forwards for this feed. Today read only for each feed; slice 7 (`access:
 * "publish"`) adds the write methods here for a feed that allows them.
 */
export function feedMethods(_entry: FeedEntry): readonly string[] {
  return FEED_METHODS;
}

/**
 * The routes of the effective set: one for each prefix of each feed with a credential. No header, no token. The egress
 * rule matches every method; `methods` are the methods that the control plane forwards (the others get a `sand:` 405).
 */
export function feedRoutes(feeds: EffectiveFeed[]): { feed: string; host: string; path: string; methods: string[] }[] {
  return feeds.flatMap((feed) =>
    feed.credential.owner === "public" ? [] : feed.entry.prefixes.map((prefix) => ({ feed: feed.entry.name, host: feed.entry.host, path: `${prefix}*`, methods: [...feedMethods(feed.entry)] })),
  );
}

/**
 * The refusal routes: each prefix of each feed with a credential in the catalog that is not in the effective set. The
 * egress sends a request there to the control plane too, which answers a `sand:` 403 (audited), so that the client never
 * gets the uncredentialed 401 of the feed service. A public feed has none: its host is not a route.
 */
export function feedRefusalRoutes(catalog: FeedCatalog, feeds: EffectiveFeed[]): { feed: string; host: string; path: string }[] {
  const inSet = new Set(feeds.map((feed) => feed.entry.name));
  return [...catalog.values()].flatMap((entry) =>
    entry.public || inSet.has(entry.name) ? [] : entry.prefixes.map((prefix) => ({ feed: entry.name, host: entry.host, path: `${prefix}*` })),
  );
}

/** The catalog feed (with a credential) for an original host and path, or null: the same match as `feedFor`. */
export function catalogFeedFor(catalog: FeedCatalog, host: string, path: string): FeedEntry | null {
  const name = host.toLowerCase().replace(/:443$/, "").replace(/\.$/, "");
  const lower = path.toLowerCase();
  return [...catalog.values()].find((entry) => !entry.public && entry.host === name && entry.prefixes.some((prefix) => lower.startsWith(prefix.toLowerCase()))) ?? null;
}

/**
 * The feed of the effective set for an original host and path, or null. The path must start with a prefix of the feed;
 * Azure Artifacts paths are not case sensitive, so the match ignores case.
 */
export function feedFor(feeds: EffectiveFeed[], host: string, path: string): EffectiveFeed | null {
  const name = host.toLowerCase().replace(/:443$/, "").replace(/\.$/, "");
  const lower = path.toLowerCase();
  return (
    feeds.find((feed) => feed.credential.owner !== "public" && feed.entry.host === name && feed.entry.prefixes.some((prefix) => lower.startsWith(prefix.toLowerCase()))) ?? null
  );
}

/** True if a redirect of the feed may go to this host: the host of the feed or one of its content hosts. */
export function feedRedirectAllowed(entry: FeedEntry, host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === entry.host) return true;
  return entry.contentHosts.some((pattern) => (pattern.startsWith("*.") ? name.endsWith(pattern.slice(1)) && name.length > pattern.length - 1 : name === pattern));
}

/** The view of the effective set for `sand feeds`: each rule with no header, the credential kind, the hosts. */
export function feedViews(feeds: EffectiveFeed[]): FeedView[] {
  return feeds.map((feed) => ({
    name: feed.entry.name,
    kind: feed.entry.kind,
    url: feed.entry.url,
    credential: feed.credential,
    rules: feedRoutes([feed]).map(({ host, path, methods }) => ({ host, path, methods })),
    egressHosts: egressHostsOf(feed),
    configure: feed.entry.configure,
    ...(feed.entry.scopes.length > 0 ? { scopes: [...feed.entry.scopes] } : {}),
  }));
}

export { CatalogError };

/** The managed identities (client IDs) and the Key Vault secret names that the catalog uses, each once. */
export function feedCredentialSources(catalog: FeedCatalog): { identities: string[]; secrets: string[] } {
  const identities = new Set<string>();
  const secrets = new Set<string>();
  for (const entry of catalog.values()) {
    const agent = entry.credential?.agent;
    if (agent && "managedIdentity" in agent) identities.add(agent.managedIdentity);
    if (agent && "secret" in agent) secrets.add(agent.secret);
    if (entry.credential?.shared) secrets.add(entry.credential.shared.secret);
  }
  return { identities: [...identities], secrets: [...secrets] };
}
