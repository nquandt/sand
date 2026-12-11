/**
 * Package feeds (docs/package-feeds.md): the shapes that the CLI and the control plane share. The catalog itself and
 * its checks are in src/control/feeds.ts.
 */

/** A feed name in the catalog, in a profile, in `--feed`, in `identities[].feeds` and in `policy.feeds`. */
export const FEED_NAME = /^[a-z][a-z0-9-]{0,39}$/;

export const FEED_KINDS = ["nuget", "npm", "pypi", "maven", "oci", "http"] as const;
export type FeedKind = (typeof FEED_KINDS)[number];

/**
 * The feed selection of a sandbox (docs/package-feeds.md, section 5.2, level 3): the names of the profile and of
 * `sand new --feed`, and whether the feeds with `default: true` apply. Not there on a sandbox: `{ names: [], defaults:
 * true }`. The control plane keeps the selection, not its result: the effective set comes from the catalog.
 */
export interface FeedSelection {
  names: string[];
  /** False: `--no-default-feeds`. */
  defaults: boolean;
}

/**
 * The warning of the deprecated feed selection (0.24.0: the profile key `feeds`, `sand new --feed`,
 * `--no-default-feeds`), or null when none is used. It is accepted for one more release and then removed: a sandbox
 * gets each feed with a credential that its owner can use without it, and the project names its feeds in its own
 * client settings (docs/package-feeds.md, section 5.2).
 */
export function feedSelectionDeprecation(used: { profile: string | null; feed: boolean; noDefaults: boolean }): string | null {
  const parts = [
    ...(used.profile !== null ? [`the key "feeds" of the profile "${used.profile}"`] : []),
    ...(used.feed ? ["--feed"] : []),
    ...(used.noDefaults ? ["--no-default-feeds"] : []),
  ];
  if (parts.length === 0) return null;
  const remove = used.profile !== null ? ` Remove it: sand profile unset ${used.profile} feeds` : "";
  return `sand: ${parts.join(", ")} ${parts.length === 1 ? "is" : "are"} deprecated since 0.25.0 and will be removed in a future release. A sandbox gets each package feed with a credential that it may use without a selection; the selection now changes only the public feeds (default: true in the catalog).${remove}`;
}

/** The most names in one selection or one list. */
export const MAX_FEED_NAMES = 50;

/** Why a value is not a feed selection, or null. */
export function feedSelectionProblem(value: unknown, label = '"feeds"'): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return `${label} must be { "names": [...], "defaults": true | false }`;
  const { names, defaults, ...rest } = value as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) return `${label} has the unknown key "${unknown}"`;
  if (typeof defaults !== "boolean") return `${label}.defaults must be true or false`;
  return feedNamesProblem(names, `${label}.names`);
}

/** Why a value is not a list of feed names, or null. */
export function feedNamesProblem(value: unknown, label: string): string | null {
  if (!Array.isArray(value) || value.length > MAX_FEED_NAMES) return `${label} must be a list of at most ${MAX_FEED_NAMES} feed names`;
  for (const name of value) {
    if (typeof name !== "string" || !FEED_NAME.test(name)) return `${label} has a name that is not a feed name: ${JSON.stringify(name)}`;
  }
  if (new Set(value).size !== value.length) return `${label} has a name two times`;
  return null;
}

/**
 * Who gives the credential of a feed for one sandbox. `public`: no credential and no route. The value of a credential
 * is never in an answer.
 */
export type FeedCredentialUse =
  | { owner: "public" }
  | { owner: "person"; source: "azure-devops" | "entra" }
  | { owner: "agent"; source: "managedIdentity" | "githubApp" | "secret" }
  | { owner: "shared"; source: "secret" };

/** One rule of a feed as `sand feeds` shows it: no header, no token. */
export interface FeedRuleView {
  host: string;
  path: string;
  methods: string[];
}

/** One feed of the effective set of a sandbox. */
export interface FeedView {
  name: string;
  kind: FeedKind;
  url: string;
  credential: FeedCredentialUse;
  /** The egress rules of the route. Empty for a public feed. */
  rules: FeedRuleView[];
  /** The hosts that the egress lets out for this feed in the modes "deny" and "allow-list". */
  egressHosts: string[];
  /** True: Sand writes the client settings of the feed (section 4.4). */
  configure: boolean;
  /** npm only, when the entry has them: the scopes of `@<scope>:registry=`. */
  scopes?: string[];
}

/** A feed of the selection that the sandbox does not get, and why. */
export interface FeedLeftOut {
  name: string;
  reason: string;
}

/** `GET /v1/sandboxes/<id>/feeds`. */
export interface SandboxFeeds {
  selection: FeedSelection;
  feeds: FeedView[];
  leftOut: FeedLeftOut[];
  /** The policy of the session (R-15), or null: no limit. */
  policy: string[] | null;
}

/** One entry of `GET /v1/feeds`: the catalog as a person sees it (no secret name, no client ID). */
export interface CatalogFeedView {
  name: string;
  kind: FeedKind;
  url: string;
  public: boolean;
  default: boolean;
  configure: boolean;
  /** The credential owners that the entry has: "person", "agent", "shared". Empty for a public feed. */
  credentials: ("person" | "agent" | "shared")[];
}
