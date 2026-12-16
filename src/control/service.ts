import { API_VERSION, CLIENT_HEADER, FEATURES, REQUIRES, SERVICE_HEADER, IMAGE_VERSION, VERSION, clientVersion, compareVersions, sameRelease } from "../version.ts";
import { SessionApi, SessionApiError, type SandboxHost, type SessionApiOptions } from "./sessions/api.ts";
import type { SessionStore } from "./sessions/store.ts";
import { APP_PREFIX, WebApp } from "./web-app.ts";
import { cleanRepoKey, MAX_REPOS } from "../contract/repo.ts";
import { CLONE_PRELUDE, cloneSteps, type RepositoryCheck, type RepoSpec } from "../contract/repo-spec.ts";
import { DEFAULT_NETWORK_WAIT, type NetworkWait, waitForNetwork } from "../contract/sandbox-network.ts";
import { cleanRepoKey as cleanSharedRepoKey } from "@sand/repo-key";
import { isReleaseTarget, OMP_FILE, OMP_RELEASE, toolPath } from "../contract/release.ts";
import type { ReleaseStore } from "./release.ts";
import type { SessionFileStore } from "./session-files.ts";
import type { Gateway, GatewayLogin, GatewayUsage } from "./gateway.ts";
import { DEFAULT_MAX_CONTEXT_WINDOW, defaultModel, type ModelList } from "../contract/models.ts";
import {
  advertisedHead,
  type GitAccount,
  type GitAppCredential,
  type GitHost,
  type GitRequest,
  gitReadKey,
  isPushProbe,
  parseGitPath,
  protectedUpdates,
  receivePackCommands,
  type RefUpdate,
  refusedPush,
  type RepositoryInfo,
  upstreamFacts,
} from "./git.ts";
import { gunzipSync } from "node:zlib";
import {
  type AgentIdentity,
  type AgentSettings,
  audienceKey,
  audienceRefusal,
  AgentTokenError,
  type AgentTokenSource,
  AZURE_DEVOPS_HOST,
  DEFAULT_GIT_APP,
  type GitPolicy,
  findPolicy,
  policyRepository,
  resourceScope,
} from "./agents.ts";
import { GitAppError } from "./github-app.ts";
import { RefusalLog } from "./git-list.ts";
import { GitAccessStore, outcomeResponse, proxyDecision } from "./git-access.ts";
import { gitRefusal, mcpRefusal, outsidePrefix, prefixMessage } from "./session-policy.ts";
import { observeAnswer, pullRequestCalls, pullRequestOfResult } from "./pull-requests.ts";
import { displayKey, listAccess, type GitRepositories } from "@sand/repo-key/pattern";
import { ActivityRun, lastLineOf, lifecycleRow, type ActivityWriter, type LifecycleAction, type RunKind, type StepLog } from "./activity.ts";
import { IdentityError, type UserVerifier, type VerifiedToken } from "./identity.ts";
import {
  ACTOR_HEADER, ACTOR_NAME_HEADER, AGENT_HOST_LABEL_PREFIX, AGENT_HOST_ROLE, AGENT_OWNER_PREFIX, isAgentOwner, ON_BEHALF_OF_HEADER,
  OWNER_HEADER, parseActor, parseVia, SERVICE_GRANT_DAYS, SERVICE_PRINCIPAL_PREFIX, SERVICE_ROLE, type ServiceApp, type ServiceList,
  type ServiceMode, VIA_HEADER, viaOrigin,
} from "../contract/service.ts";
import { LoginExpired, type LoginResult, type ProviderAdapter } from "./provider.ts";
import type { Sealer } from "./seal.ts";
import { NotifyConfigurationError, NotifyDeliveryError, TeamsNotifications, type NotifyFetch } from "./notify.ts";
import { EGRESS_GRACE_MS, EGRESS_PENDING_MS, EGRESS_RENEW_MS, EGRESS_REPLACED_MAX, EGRESS_TICKET_MS, EGRESS_TICKET_PREFIX, egressPath, openEgressTicket, sealEgressTicket } from "./egress-ticket.ts";
import { relayGrantToken } from "./relay-token.ts";
import type { AuditEntry, ComputerRecord, KeptMcp, KeptSpec, SandboxEntry, SandboxToken, Store, User, UserAdmission, UsageSum } from "./store.ts";
import { COMPUTER_PLATFORMS, ComputerStatus, CREATE_MS, newComputerId, newComputerToken, OPERATION_MS, PING_MS, type HostDialer } from "./computers.ts";
import { CHALLENGE_MS, COMPUTER_REVOKED, COMPUTER_TOKEN_PREFIX, COMPUTER_UNKNOWN, HostError, verifyRegistration, type HostArgs, type HostOp, type HostResult } from "../host/protocol.ts";
import { randomBytes } from "node:crypto";
import { grantLive } from "./store.ts";
import { type Backend, type DockerHosts, isSettled, LOCAL_FORWARD_HEADERS, type PlacementState, type RequestRule } from "../contract/backend.ts";
import { EGRESS_TICKET_REPLACED, type ExecRequest, type Placement, SandError, type SandboxSpec, validateSpec } from "../contract/types.ts";
import type { LoginStatus, CloudState } from "../client/control.ts";
import { AZURE_LOGIN, CLAUDE_ENV_PREFIX, connectSandbox, OMP_SETUP_DONE, OUTSIDE_TOKEN } from "../client/gateway.ts";
import { ensureLink } from "../client/link.ts";
import {
  FORWARD_BODY_LIMIT,
  FORWARD_HOSTS,
  forwardHost,
  forwardRequestHeaders,
  forwardResponseHeaders,
  forwardUrl,
  placeholderToken,
} from "./forward.ts";
import {
  RELAY_BODY_LIMIT,
  RELAY_METHODS,
  RELAY_TIMEOUT_MS,
  relayBaseHeaders,
  relayRequestHeaders,
  relayResponseHeaders,
  setRelayFacts,
  relayScope,
  relayTarget,
  type RelayTokenSource,
} from "./relay.ts";
import { gatewayKeyProvider, gatewayKeyVariable, type GatewayInfo, type McpGateway, sendsIdentityHeaders, UPSTREAM_TOKEN_HEADER } from "../contract/gateway.ts";
import { parseEntries, type McpEntry, type McpLayerEntry } from "../client/mcp-servers.ts";
import { syncMcp, writeSelection } from "../client/mcp-sync.ts";
import { writeInstructions } from "./instructions.ts";
import { principalOf } from "./gateways.ts";
import { newSandboxId } from "../engine/engine.ts";
import { getHarness, sessionCommand } from "../harness/registry.ts";
import { UnavailableError } from "@sand/handoff/handoff.ts";
import { isEndpointId } from "../link/frames.ts";
import { execInSandbox, lastLine } from "./sandbox-exec.ts";
import type { Link } from "./link.ts";
import { DOCKER_TUNNEL_START, DockerHostManager, ENDPOINT_ID, networkOf, relayRules, type DockerConnectAnswer, type DockerHostSettings } from "./docker-host.ts";
import { PLATFORM_CA } from "../docker-host/dial.ts";
import { notRunning, RelayGrants } from "./relay-grants.ts";
import { RelayLife, type RelayGroup, type RelayLifeOptions } from "./relay-life.ts";
import { AZURE_AGENT_DEFAULT_LIMITS } from "../backends/azure.ts";
import type { DockerTunnelOptions } from "./docker-tunnel.ts";
import { catalogFeedFor, catalogView, effectiveFeeds, feedEgressHosts, feedFor, feedMethods, feedRedirectAllowed, feedRefusalRoutes, feedRoutes, feedViews, unknownFeeds, type EffectiveFeed, type FeedCatalog } from "./feeds.ts";
import { FeedTokenError, type FeedTokens } from "./feed-tokens.ts";
import { feedSelectionProblem, type FeedCredentialUse, type FeedSelection, type SandboxFeeds } from "../contract/feeds.ts";
import { callerLabels, labelProblem, matchesLabels, parseLabelFilter, patchLabels, RESERVED_LABEL_PREFIX, type Session, type SessionPolicy } from "../contract/session.ts";

/**
 * The control plane service: identity, the vault of provider logins, the
 * refresh job and the sandbox tokens. It is one `fetch` function, thus the
 * tests call it with no network.
 *
 * Callers:
 * - An engineer (the `sand` CLI) sends an Entra token.
 * - A sandbox sends its sandbox token (prefix "sbt_").
 * - Git in a sandbox sends the sandbox token as the password of HTTP Basic (see docs/git.md).
 * - The web app (a browser) sends an Entra token, and a ticket for a terminal (see docs/web.md).
 */

/** What the web app needs before the sign-in. All values are public. */
export interface WebSettings {
  tenantId: string;
  /** The client ID of the app registration that has the address of the web app as a redirect address. */
  clientId: string;
  /** The full scope of the API, for example "api://<client ID>/sand.use". */
  scope: string;
}

/** What a new `sand` CLI needs in its configuration. All values are public. */
export interface SetupSettings {
  tenantId: string;
  /** The client ID of the API of the control plane. */
  clientId: string;
  /** The client ID of the public app registration that the CLI signs in with. */
  cliClientId: string;
  /** The delegated scope name that the API requires (default "sand.use"). */
  scope?: string;
}

export interface ServiceOptions {
  store: Store;
  verifier: UserVerifier;
  /**
   * The services that may call the `/v1` API for a person (docs/service-callers.md), from SAND_SERVICES.
   * Not there or empty: no service; a token of a service is a plain user token (delegated) or a 403 (app-only).
   */
  services?: ServiceApp[];
  /**
   * The apps that may ask for a token of a person (SAND_PERSON_CLIENTS). Null or not there: every app, as before.
   * Set: a delegated token of an app that is neither in it nor an allowed service gets 403.
   */
  personClients?: ReadonlySet<string> | null;
  /** How long a grant of a person for an app-only service holds, in days (SAND_SERVICE_GRANT_DAYS). Default 90. */
  serviceGrantDays?: number;
  /**
   * S5: the largest `limits.timeoutSeconds` and `limits.maxTurns` of a session (SAND_SESSION_MAX_TIMEOUT_SECONDS,
   * SAND_SESSION_MAX_TURNS). Not there: 24 hours and 1000.
   */
  sessionLimits?: { maxTimeoutSeconds?: number; maxTurns?: number };
  /** The app ID of sand's own API (SAND_ENTRA_CLIENT_ID). `/identity/token` gives no token for it. */
  apiClientId?: string;
  /** More identifier URIs of sand's own API (SAND_ENTRA_IDENTIFIER_URIS). `/identity/token` gives no token for them. */
  apiIdentifierUris?: string[];
  /**
   * The audiences that no sandbox gets a token for, whatever its identity (SAND_TOKEN_AUDIENCE_DENY), for example the
   * API of Agent Plane. docs/agent-identity.md, "Token audiences".
   */
  tokenAudienceDeny?: string[];
  /**
   * The images that a service may choose for a new sandbox (SAND_SERVICE_IMAGES). Not there: only the default image
   * (`cloudImage`). docs/service-callers.md.
   */
  serviceImages?: string[];
  /** Bootstrap admitted object IDs; durable entries override this set. */
  allowedUsers?: ReadonlySet<string>;
  /** Immutable administrator object IDs, always admitted and never inferred from allowedUsers. */
  adminUsers?: ReadonlySet<string>;
  sealer: Sealer;
  providers: ProviderAdapter[];
  /** The Git hosts that the Git proxy serves. Not there: the service has no Git paths. */
  gitHosts?: GitHost[];
  /**
   * The repository list of the deployment (SAND_GIT_REPOSITORIES, docs/repository-approvals.md). Null or not there:
   * no limit, as before.
   */
  gitRepositories?: GitRepositories | null;
  /** The model gateway. Not there: the service has no gateway paths. */
  gateway?: Gateway;
  /** Tests: how long a model request waits while the database is in a handoff. */
  gatewayUnavailableWaitMs?: number;
  /** 0.9.3: the default models in sequence ("<provider>/<model>"), from SAND_DEFAULT_MODEL. The first available one wins. */
  defaultModels?: string[];
  /**
   * The largest context window of a model in a sandbox (SAND_MAX_CONTEXT_WINDOW). Null: no limit. Not there:
   * DEFAULT_MAX_CONTEXT_WINDOW. The sandboxes get it in their omp settings (see contextOverrides).
   */
  maxContextWindow?: number | null;
  /** The endpoint ID of the control plane for connections to sandboxes. Not there: the service opens no terminals. */
  linkEndpoint?: string;
  /**
   * The wait for the network of a cloud sandbox before its first network step (src/contract/sandbox-network.ts). Not
   * there: DEFAULT_NETWORK_WAIT (60 s, a check each second). Tests give other values.
   */
  sandboxNetworkWait?: NetworkWait;
  /**
   * The connection to the sandboxes. With it, the control plane starts the chat bridge of a session
   * in its sandbox (`startBridge` in `POST /v1/sessions`). Its endpoint must be `linkEndpoint`.
   */
  link?: Link;
  /**
   * The dial to the local agent of a computer (docs/host-agent.md). Not there: the service has no computers
   * (`POST /v1/computers` answers 501).
   */
  hostDialer?: HostDialer;
  /** The Entra values of the sign-in of the web app (GET /v1/config). Not there: the web app cannot sign in. */
  web?: WebSettings;
  /** The folder of the built web app (apps/sand-web/dist). The control plane serves it under `/app/`. */
  webApp?: string;
  /** The settings for "sand install --control <address>". Not there: the service does not give them. */
  setup?: SetupSettings;
  /**
   * The backend for cloud sandboxes. The service uses its own identity for it,
   * thus an engineer needs no role on the cloud resources. Not there: the service makes no sandboxes.
   */
  cloud?: Backend;
  /** The image of a cloud sandbox if the request gives none. */
  cloudImage?: string;
  /**
   * The Docker host sandboxes of the cloud sandboxes (docs/docker-design.md, section 4). Only for a cloud backend with
   * `dockerHosts`. Not there, or not enabled: a cloud sandbox has no Docker.
   */
  dockerHosts?: DockerHostSettings;
  /**
   * The container group of the relay (SAND_DOCKER_RELAY_ID; docs/docker-design.md, "Slice 3 of the relay: built"). With
   * it and SAND_DOCKER_TUNNEL=relay, the control plane starts the relay on use and stops it at the last grant. Not
   * there: the relay is someone else's to run (slices 1 and 2).
   */
  relayGroup?: RelayGroup;
  /** The timing of the relay life cycle (tests). `active`: true when this copy is the writer (only it starts or stops). */
  relayLife?: Pick<RelayLifeOptions, "active" | "startTimeoutMs" | "stopTimeoutMs" | "pollMs" | "freshMs" | "failedMs" | "sleep" | "now" | "log">;
  /**
   * The VNet connection of the sandbox group (SAND_AZURE_VNET_CONNECTION). The cloud backend puts the new sandboxes and
   * Docker hosts in it; only those reach the relay. A sandbox or a Docker host made before it uses the exec tunnel.
   */
  vnetConnection?: string;
  /** The text for the "location" field of a cloud sandbox, for example the region. */
  cloudLocation?: string;
  /** The address of this service as a sandbox sees it. Not there: the service uses the address of the request. */
  publicUrl?: string;
  /** Deployment-wide Teams Workflow channel (SAND_NOTIFY_TEAMS_URL), kept only in process configuration. */
  notifyTeamsUrl?: string;
  notifyHosts?: string[];
  notifyDelaySeconds?: number;
  /** The outbound request function of the Teams sender. Tests use an in-process HTTP server. */
  notifyFetch?: NotifyFetch;
  /**
   * The hours with no activity after which the control plane retires the compute of a cloud sandbox and keeps the
   * work (docs/session-state.md, section 5). 0: no automatic retirement. Not there: 48.
   */
  autoRetireHours?: number;
  /** The oldest `sand` CLI that the service accepts, for example "0.1.0". Not there: all versions. */
  minClient?: string;
  /** The `sand` programs that the service gives to the engineers. Not there: the service has no release paths. */
  releases?: ReleaseStore;
  /** The files of the sessions outside the sandboxes (docs/session-state.md). Not there: the bridge keeps no copy. */
  sessionFiles?: SessionFileStore;
  /** The agent identities and the source of their tokens (see docs/agent-identity.md). Not there: no sandbox gets an Azure identity. */
  agents?: { settings: AgentSettings; tokens: AgentTokenSource; tenantId: string };
  /** The `fetch` of the forward path ("/azure/forward"). Not there: the global `fetch`. For tests. */
  forwardFetch?: typeof fetch;
  /** The feed catalog of the deployment (SAND_FEEDS, docs/package-feeds.md). Not there: no feeds. */
  feeds?: FeedCatalog;
  /**
   * The credentials of the feeds for agent work and shared access: the managed identities of the control plane and its
   * Key Vault (docs/package-feeds.md, section 6). Only a cloud deployment has them. Not there: those feeds are left out.
   */
  feedTokens?: FeedTokens;
  /**
   * The tokens of sand's own identity for the service relay (docs/service-callers.md, "Relay"). Not there: the relay
   * path answers 503 for a service with a relay.
   */
  relayTokens?: RelayTokenSource;
  /** The `fetch` of the service relay ("/relay"). Not there: the global `fetch`. For tests. */
  relayFetch?: typeof fetch;
  /** The MCP gateways of the deployment (SAND_GATEWAYS, docs/mcp.md). */
  gateways?: McpGateway[];
  /** The shared keys of the `sharedKey` gateways, by gateway name (SAND_GATEWAY_KEY_<NAME>). Never logged. */
  gatewayKeys?: Record<string, string>;
  /** The admin catalog of MCP servers (SAND_MCP_SERVERS), checked. */
  mcpCatalog?: Record<string, McpEntry>;
  /**
   * Permit the credentials outside the sandbox with an `http://` address of the service.
   * Only for tests: the sandbox token would cross the network in clear text.
   */
  plainRules?: boolean;
  /** The answer of the readiness probe ("/ready"). Not there: the service is always ready. */
  status?: () => { ready: boolean; [key: string]: unknown };
  /** The session store. When a handoff has not promoted yet, session paths answer 503 until it is installed. */
  sessions?: SessionStore;
  /** HTTPS browser origins allowed to call /v1 and its event stream. */
  webOrigins?: ReadonlySet<string>;
  /** The settings of the session streams. For tests. */
  sessionStreams?: SessionApiOptions;
  now?: () => Date;
}

/** The answer of a token request. For a sandbox with the credentials outside: the placeholder, and if the rules changed. */
type TokenAnswer =
  | { token: string; sandboxId: string }
  | { token: typeof OUTSIDE_TOKEN; sandboxId: string; credentialsOutside: true; rules: "kept" | "set" }
  | {
      /** A local proxy: the CLI puts the token in the rules of the proxy, not in the sandbox. */
      token: string;
      sandboxId: string;
      credentialsOutside: true;
      rules: "local";
      requestRules: RequestRule[];
      forwardHeaders: { host: string; target: string };
      /** The hosts that the proxy lets out in the modes "deny" and "allow-list" (the feeds). Since 0.24.0. */
      allowHosts?: string[];
    };

/**
 * What the rules hash of a placement covers: the rules with no token, and the allow hosts of the feeds. With no allow
 * hosts, only the rules: the hash of a sandbox with no feed stays as before the feeds.
 */
function ruleShape(rules: RequestRule[], allowHosts: string[]): unknown {
  return allowHosts.length ? { rules, allowHosts } : rules;
}

/** The last line of each feed refusal: the agent must not look for a token. */
const FEED_GO_AROUND = "sand: Feeds come through Sand. Do not look for a token or another way to reach the feed. Tell the user, and do other work.";
/** At most one audit row an hour for each sandbox, feed and refusal. */
const FEED_AUDIT_EVERY_MS = 3_600_000;
/** More headers of the sandbox that never go to a feed: the API keys of the package clients. */
const FEED_DROP_HEADERS = ["x-nuget-apikey", "x-npm-otp", "npm-otp", "private-token", "x-jfrog-art-api"];

/** A refusal of the feed path: `sand:` lines as text, never a detail of a token. */
function feedRefusal(status: number, lines: string[], extra: Record<string, string> = {}): Response {
  return new Response(`${lines.join("\n")}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...extra } });
}

/** The lines when the feed refused the credential (401 or 403). */
function credentialFailedLines(name: string, credential: FeedCredentialUse): string[] {
  const first = `sand: The feed "${name}" refused the credential that Sand sent.`;
  if (credential.owner === "person") {
    return [first, "sand: The owner of this sandbox needs read access to the feed, or can run \"sand login azure-devops\" again.", FEED_GO_AROUND];
  }
  return [first, "sand: An operator must give the credential of the feed read access.", FEED_GO_AROUND];
}

/** The real address of a feed request: https on the original host, the original path and query. Null: not valid. */
function feedTarget(host: string, target: string): URL | null {
  if (!/^[a-z0-9.-]+$/.test(host) || !target.startsWith("/") || target.startsWith("//") || target.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(target, `https://${host}`);
  } catch {
    return null;
  }
  return url.hostname === host && url.protocol === "https:" && url.port === "" ? url : null;
}

/** What the CLI sends with a token request. A CLI of version 0.4.0 sends no body. */
interface TokenInput {
  fresh: boolean;
  /** "local": the CLI can put the rules in a proxy on the computer of the engineer. */
  proxy: string | null;
  /** The SHA-256 hash (hex) of the token in the rules of the local proxy. Null: no rules. */
  held: string | null;
}

/** Where the egress proxy of a sandbox with the credentials outside is. */
type ProxyMode = "cloud" | "local";

/** A new sandbox on a computer of the local agent (docs/host-agent.md, section 7). */
type ComputerSandboxInput = {
  sandboxId: string;
  name: string;
  harness: string;
  computer: string;
  repos?: RepoSpec[];
  instructions?: string;
  labels?: Record<string, string>;
  image?: string;
};

type Caller =
  /** A person. `computer`: the call came with the token of a computer of the person (docs/host-agent.md, section 4.3). */
  | { kind: "user"; user: User; computer?: ComputerRecord }
  /**
   * A sandbox. `egress`: it came with an egress ticket (src/control/egress-ticket.ts), valid only on the paths of the
   * egress rules; the token is the record that the ticket stands for, whose secret is in no place.
   */
  | { kind: "sandbox"; user: User; token: SandboxToken; egress?: true }
  /**
   * A service that acts for `user` (docs/service-callers.md). A separate kind, thus every check that wants a person
   * (`userOnly`, `requireAdmin`) refuses it, and a new path is closed to services until it is in `serviceRequest`.
   */
  | {
    kind: "service"; user: User; service: ServiceApp; mode: ServiceMode; expiresAt: number | null; host?: HostFacts;
    /**
     * The chain of services of an agent host call (`x-via`, then the host; docs/agent-host.md, section 15): principals,
     * the origin first. Only from an agent host; not there: no chain (the audit `via` is the app ID).
     */
    chain?: string[];
    carrier?: CarrierFacts;
  };

/**
 * The facts of a call of an agent host (docs/agent-host.md). The caller is a `service` with the mode `agent-host`;
 * its `user` is the agent owner (`agent:<identity>`), not a person.
 */
interface HostFacts {
  identity: string;
  /** `user:<object ID>` or `agent:<id>` (x-sand-actor). Null: the call did not name one (a read). */
  actor: string | null;
  /** The display name of the actor (x-sand-actor-name). */
  actorName: string | null;
}

/**
 * R-7 (docs/agent-host.md, section 15): an agent host with the mode `app` acts for a person (`x-sand-on-behalf-of`).
 * The caller is a `service` with the mode `app`; its `user` is the person.
 */
interface CarrierFacts {
  /** The app ID of the first service of the chain: the grant of the person to it holds. */
  origin: string;
  /** `x-sand-actor`, else the person (`user:<object ID>`). Recorded only. */
  actor: string;
  actorName: string | null;
}

type ServiceCaller = Extract<Caller, { kind: "service" }>;
/** App-only service identity for the service-wide event feed; no person or on-behalf-of header is involved. */
type ServiceFeedCaller = { kind: "service-feed"; service: ServiceApp; expiresAt: number | null };

/** True: a SQLite error of a unique index or key. */
export function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT")) || (error instanceof Error && /UNIQUE constraint failed/.test(error.message));
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const TOKEN_PREFIX = "sbt_";
const NO_INPUT: TokenInput = { fresh: false, proxy: null, held: null };
/** The placement reference in the rules record of a local proxy. */
const LOCAL_RULES_REF = "local";
/**
 * The forward path of the feed rules of a Docker host (docs/package-feeds.md, "The Docker host"). Only those rules send
 * a request here; the rules of the agent sandbox use `/feeds/forward`. So the agent sandbox cannot claim to be its
 * Docker host.
 */
const DOCKER_HOST_FEED_PATH = "/feeds/forward/docker-host";
/** The context of the sealed ticket in the feed rules of a Docker host. */
const DOCKER_HOST_TICKET = "docker-host-feeds";
/**
 * Make the agent sandbox trust the authority of the egress proxy of its Docker host (docs/docker-design.md, "The
 * certificate authority of the sandbox"): `sh -c <script> sand-host-ca`, with SAND_HOST_CA (the PEM of the Docker
 * host). The CA list of the sandbox is the `sand-ca` secret of a build, and a step in the Docker host must trust that
 * authority. If the list has it already (the same platform authority), nothing changes ("same"); else the script adds
 * it with `sudo -n` ("added"; no sudo: "no-sudo").
 */
export const HOST_CA_SCRIPT = `c="$SAND_HOST_CA"
b=$(printf '%s\\n' "$c" | sed '/-----/d' | tr -d '\\r\\n ')
if [ -z "$b" ]; then echo none; exit 0; fi
if tr -d '\\r\\n ' </etc/ssl/certs/ca-certificates.crt 2>/dev/null | grep -qF -- "$b"; then echo same; exit 0; fi
n=/usr/local/share/ca-certificates/sand-docker-host.crt
if printf '%s\\n' "$c" | sudo -n tee "$n" >/dev/null 2>&1 && sudo -n update-ca-certificates >/dev/null 2>&1; then echo added; else echo no-sudo; fi
`;
/** A login that an engineer started and did not complete is removed after this time. */
const LOGIN_TTL_MS = 15 * 60 * 1000;
/** If a refresh fails for a different reason than an expired login, try again after this time. */
const RETRY_MS = 5 * 60 * 1000;
/** How long a model request waits while the database is in a handoff (a deploy) before it gets a 503. */
const GATEWAY_UNAVAILABLE_WAIT_MS = 15_000;

/** The most rule changes of one call of `renewEgressTickets` (each waits about 4 s for the rules to settle in Azure). */
const RENEW_BATCH = 10;
/** The most due sandboxes that one call of `renewEgressTickets` reads (some can wait for a retry). */
const RENEW_SCAN = 200;
/** A renewal that failed is tried again after this time (well inside EGRESS_RENEW_MS). */
const RENEW_RETRY_MS = 2 * 60_000;

/** The hours with no activity before the automatic retirement of a cloud sandbox (SAND_AUTO_RETIRE_HOURS). */
export const DEFAULT_AUTO_RETIRE_HOURS = 48;
/** A download ticket for a `sand` program is good for this time. */
const RELEASE_TICKET_MS = 10 * 60_000;
/** A browser must open the terminal connection in this time after it got the ticket. */
const TERMINAL_TICKET_MS = 60 * 1000;
/** Git account lookups are a process-local LRU; evictions only repeat a remote identity lookup. */
const MAX_GIT_ACCOUNT_CACHE = 512;
const REPOSITORY_CHECK_TTL_MS = 60_000;
const MAX_REPOSITORY_CHECK_CACHE = 512;
/** Expired agent-token audit keys are swept at most once a minute during identity traffic. */
const AGENT_TOKEN_CACHE_SWEEP_MS = 60_000;
/** The service asks the cloud backend for the states of the sandboxes at most one time in this period. */
const STATES_TTL_MS = 10 * 1000;
/** The HTTP status for each error code of a backend. */
const SAND_ERROR_STATUS = { not_found: 404, conflict: 409, invalid: 400, bad_state: 409, unsupported: 405, backend: 502 } as const;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
/** The most rows of one answer of GET /v1/sandboxes/<id>/activity. */
const ACTIVITY_PAGE = 500;
/** The most computers of the local agent that one person has, not revoked (docs/host-agent.md, section 4.4). */
const MAX_COMPUTERS = 20;
const OBJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Buffer.from(digest).toString("hex");
}

function newToken(): string {
  return TOKEN_PREFIX + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

/** The largest body of one Git request. The service holds it in memory before it sends it on. */
const MAX_GIT_BODY = 64 * 1024 * 1024;
/** Git sends these headers, and the Git host needs them. */
const GIT_REQUEST_HEADERS = ["content-type", "content-encoding", "accept", "git-protocol", "user-agent"];
/** The headers that can carry the sandbox token. They stop at the service. */
const TOKEN_HEADERS = ["authorization", "x-api-key", "x-identity-header", "proxy-authorization", "cookie"];

const json = (body: unknown, status = 200) => Response.json(body, { status });
const isAbortError = (error: unknown): error is Error => error instanceof Error && error.name === "AbortError";


/** Add the counts of a usage sum to another. */
function addSum(
  into: { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number },
  from: { requests: number; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number },
): void {
  into.requests += from.requests;
  into.input += from.input;
  into.output += from.output;
  into.cacheRead += from.cacheRead;
  into.cacheWrite += from.cacheWrite;
  into.costUsd += from.costUsd;
}

/**
 * The command that starts the chat bridge of a session through sand-link.
 * sand-link runs it in a pseudo terminal. When the script stops, the kernel sends SIGHUP
 * to its process group, and the bridge can get it before `setsid` and `nohup` take effect.
 * Thus the command ignores SIGHUP first; the bridge gets that setting. The image must have recipe 7 or later.
 */
/** The repositories to clone into a new sandbox, and the lines of the transcript. */
interface CloneRequest {
  repos: RepoSpec[];
  progress: (text: string, level: "info" | "error") => Promise<void>;
}

/**
 * The Git host of a repository key, the address that a sandbox clones, and the repository path at the host (the
 * form of the Git policies: `owner/name`, or `<org>/<project>/<repo>` for Azure DevOps).
 */
interface CloneTarget {
  host: GitHost;
  url: string;
  path: string;
  /** The path at the upstream, each part URL-encoded, for the check (`<upstream>/<upstreamPath>/info/refs`). */
  upstreamPath: string;
}

/** The name of a Git host for a person, in a transcript line. */
function gitHostLabel(host: GitHost): string {
  return host.name === "azure-devops" ? "Azure DevOps" : host.name === "github" ? "GitHub" : host.host;
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export function bridgeStartArgv(sessionId: string, harness: string): string[] {
  return ["bash", "-c", `trap '' HUP; exec sand-bridge-start "$@"`, "sand-bridge-start", sessionId, harness, "-"];
}

/**
 * The error as UnavailableError, or null if it is a different error. The write gate of the handoff (`closeSqliteGate`
 * of `@sand/handoff`) sets `PRAGMA query_only` on the writer database before its last sync. A request that got that
 * database from `write()` just before the gate then gets `SQLITE_READONLY` from bun:sqlite. It is the same case as a
 * write on a copy that is not the writer: the client tries again (HTTP 503 with `Retry-After`).
 */
function asUnavailable(error: unknown): UnavailableError | null {
  if (error instanceof UnavailableError) return error;
  if ((error as { code?: unknown } | null)?.code === "SQLITE_READONLY") return new UnavailableError("this instance is not the writer now");
  return null;
}

export class ControlPlane {
  private readonly store: Store;
  private readonly verifier: UserVerifier;
  /** The allowed services, by app ID (lower case). */
  private readonly services: Map<string, ServiceApp>;
  private readonly personClients: ReadonlySet<string> | null;
  private readonly grantMs: number;
  private readonly apiClientId: string | null;
  /** The audiences of sand's own API, normalized: `/identity/token` gives no token for them. */
  private readonly ownAudiences: ReadonlySet<string>;
  /** SAND_TOKEN_AUDIENCE_DENY, as `audienceKey` forms: no sandbox gets a token for them. */
  private readonly tokenAudienceDeny: ReadonlySet<string>;
  /** The dedupe of the audit record `token.refused`. */
  private readonly tokenRefusals: RefusalLog;
  private readonly serviceImages: ReadonlySet<string>;
  private readonly allowedUsers: ReadonlySet<string>;
  private readonly adminUsers: ReadonlySet<string>;
  private readonly sealer: Sealer;
  /** The model providers. */
  private readonly providers: Map<string, ProviderAdapter>;
  /** The Git hosts, by DNS name. */
  private readonly gitHosts: Map<string, GitHost>;
  /** The repository list of the deployment. Null: no limit. */
  private readonly gitList: GitRepositories | null;
  /** The dedupe of the audit record `git.refused`. */
  private readonly gitRefusals: RefusalLog;
  /** The approvals of the Git proxy (slice A2), on the session store; the migration of the owned keys runs once. */
  private gitApprovalsReady: Promise<GitAccessStore | null> | undefined;
  /** The Git identity of each login, by "<user>/<provider>". `updatedAt` of the login: a new login reads the account again. */
  private readonly accounts = new Map<string, { updatedAt: string; account: GitAccount }>();
  /** Repository checks are short-lived per-person/per-key facts; answers never contain credentials. */
  private readonly repositoryChecks = new Map<string, { expiresAt: number; answer: RepositoryCheck }>();
  /** All adapters that have a login in the vault: model providers and Git hosts. */
  private readonly adapters: Map<string, ProviderAdapter>;
  private readonly now: () => Date;
  private readonly gateway: Gateway | undefined;
  private gatewayActive = 0;
  private readonly gatewayUnavailableWaitMs: number;
  private readonly defaultModels: string[];
  private readonly maxContextWindow: number | null;
  private readonly status: ServiceOptions["status"];
  private readonly minClient: string;
  private readonly releases: ReleaseStore | undefined;
  private readonly sessionFiles: SessionFileStore | undefined;
  private readonly linkEndpoint: string | undefined;
  private readonly networkWait: NetworkWait;
  private readonly hostDialer: HostDialer | undefined;
  private readonly computerStatus: ComputerStatus | undefined;
  private readonly web: WebSettings | undefined;
  private readonly webApp: WebApp | undefined;
  private readonly setup: SetupSettings | undefined;
  private readonly cloud: Backend | undefined;
  private readonly cloudImage: string;
  /** The Docker hosts of the cloud sandboxes. Not there: no Docker in a cloud sandbox. */
  readonly dockerHosts: DockerHostManager | undefined;
  /** The relay grants and their rules (src/control/relay-grants.ts). Only with SAND_DOCKER_TUNNEL=relay. */
  readonly relayGrants: RelayGrants | undefined;
  /** The life cycle of the relay of the deployment (only with `relayGroup`). */
  readonly relayLife: RelayLife | undefined;
  private readonly vnetConnection: string | undefined;
  private readonly cloudLocation: string;
  private readonly publicUrl: string | undefined;
  private readonly autoRetireMs: number;
  /** The address of this service from the last request, for the work of a timer when SAND_PUBLIC_URL is not set. */
  private lastOrigin: string | undefined;
  private retiringIdle = false;
  private readonly agents: ServiceOptions["agents"];
  /** The feed catalog of the deployment (docs/package-feeds.md). */
  private readonly feeds: FeedCatalog;
  private readonly feedTokens: FeedTokens | undefined;
  /** The time of the last audit row of a feed refusal, by sandbox, feed and action (feedAudit). */
  private readonly feedAudits = new Map<string, number>();
  /** The shape of the rules that this process set on each Docker host (by ref); a restart sets them again once. */
  private readonly hostRuleShapes = new Map<string, string>();
  /** One change of the rules of a Docker host at a time (by ref). */
  private readonly hostRuleChanges = new Map<string, Promise<unknown>>();
  /**
   * The end of the tokens in the rules that this process set on each Docker host (the feed ticket and the relay grant
   * token), with what a renewal needs. `renewEgressTickets` sets them again before the end.
   */
  private readonly hostRuleEnds = new Map<string, { end: number; owner: { userId: string; sandboxId: string }; placement: Placement }>();
  /** A renewal of the egress rules that failed waits until this time (ms), by `<user>/<sandbox>`. */
  private readonly renewWait = new Map<string, number>();
  /** True while `renewEgressTickets` runs. */
  private renewing = false;
  private readonly forwardFetch: typeof fetch;
  private readonly relayTokens: RelayTokenSource | undefined;
  private readonly relayFetch: typeof fetch;
  private readonly gateways: Map<string, McpGateway>;
  private readonly gatewayKeys: Record<string, string>;
  private readonly mcpCatalog: Record<string, McpEntry>;
  private readonly plainRules: boolean;
  /** The end time of the last token that each sandbox got for each resource. An audit event is made only for a new token. */
  private readonly agentTokens = new Map<string, number>();
  private agentTokenPrunedAt = 0;

  /** The last answer of the cloud backend about the states, by the reference of the placement. */
  private states: { at: number; byRef: Map<string, PlacementState> } | undefined;
  /**
   * The start and the stop in progress, by "<user ID>/<sandbox ID>". A second start of the same sandbox waits for the
   * first (single flight), and an exec during a start waits for the start (`ensureRunning`). For this copy of the
   * service only.
   */
  private readonly transitions = new Map<string, { action: "start" | "stop"; prepare: boolean; done: Promise<SandboxEntry> }>();
  /**
   * The new compute in progress for a retired or lost sandbox, by "<user ID>/<sandbox ID>" (single flight). A start and
   * a queued prompt can both ask for it at once; the second waits for the first and uses its compute. Before, each made
   * compute, and the second had no kept spec: the first had removed the placement that holds it. For this copy of the
   * service only: the deploy has at most one replica (infra/control.bicep, `maxReplicas: 1`), and only the writer writes.
   */
  private readonly recreating = new Map<string, Promise<boolean>>();

  /** The session paths are installed with the session store after a handoff promotion. */
  private sessionApi: SessionApi | undefined;
  /** The session store itself. */
  private sessionStore: SessionStore | undefined;
  private readonly sessionStreams: SessionApiOptions | undefined;
  private readonly sessionLimits: ServiceOptions["sessionLimits"];
  private readonly webOrigins: ReadonlySet<string>;
  private readonly sessionLink: Link | undefined;
  private readonly notifications: TeamsNotifications;

  get sessions(): SessionApi | undefined {
    return this.sessionApi;
  }

  constructor(options: ServiceOptions) {
    this.sessionStore = options.sessions;
    this.sessionApi = undefined;
    this.sessionStreams = options.sessionStreams;
    this.sessionLimits = options.sessionLimits;
    this.sessionLink = options.link;
    this.cloud = options.cloud;
    this.cloudImage = options.cloudImage ?? "sand-base";
    this.cloudLocation = options.cloudLocation ?? "cloud";
    this.publicUrl = options.publicUrl?.replace(/\/+$/, "");
    this.autoRetireMs = Math.max(0, options.autoRetireHours ?? DEFAULT_AUTO_RETIRE_HOURS) * 3_600_000;
    this.agents = options.agents;
    this.feeds = options.feeds ?? new Map();
    this.feedTokens = options.feedTokens;
    this.forwardFetch = options.forwardFetch ?? fetch;
    this.relayTokens = options.relayTokens;
    this.relayFetch = options.relayFetch ?? fetch;
    this.gateways = new Map((options.gateways ?? []).map((gateway) => [gateway.name, gateway]));
    this.gatewayKeys = options.gatewayKeys ?? {};
    this.mcpCatalog = options.mcpCatalog ?? {};
    this.plainRules = options.plainRules === true;
    this.linkEndpoint = options.linkEndpoint;
    this.networkWait = options.sandboxNetworkWait ?? DEFAULT_NETWORK_WAIT;
    this.hostDialer = options.hostDialer;
    this.computerStatus = options.hostDialer ? new ComputerStatus(options.hostDialer, () => this.now()) : undefined;
    this.web = options.web;
    this.webApp = options.webApp ? new WebApp(options.webApp) : undefined;
    this.setup = options.setup;
    this.status = options.status;
    this.minClient = options.minClient ?? "0.0.0";
    this.releases = options.releases;
    this.sessionFiles = options.sessionFiles;
    this.store = options.store;
    const hosts = options.cloud?.dockerHosts;
    this.dockerHosts = options.cloud && hosts && options.dockerHosts?.enabled
      ? new DockerHostManager({ backend: options.cloud as Backend & { dockerHosts: DockerHosts }, store: this.store, settings: options.dockerHosts, image: this.cloudImage, now: () => this.now() })
      : undefined;
    const ruleSetter = options.cloud?.requestRules;
    const relayMode = this.dockerHosts?.tunnelMode === "relay" && !!ruleSetter;
    this.vnetConnection = options.vnetConnection || undefined;
    this.relayLife = relayMode && options.relayGroup
      ? new RelayLife({
          ...options.relayLife,
          group: options.relayGroup,
          url: options.dockerHosts!.relayUrl!,
          addresses: options.dockerHosts!.relayAddresses!,
          liveGrants: async () => {
            const now = this.now().toISOString();
            return (await this.store.openConnectionGrants()).filter((grant) => grantLive(grant, now)).length;
          },
        })
      : undefined;
    this.relayGrants = relayMode && ruleSetter && this.dockerHosts
      ? new RelayGrants({
          store: this.store,
          hosts: this.dockerHosts,
          setRules: (placement, grant, owner) => this.setDockerHostRules(owner, placement, { grant }).then(() => undefined),
          refreshRules: (userId, sandboxId) => this.refreshRules(userId, sandboxId),
          now: () => this.now(),
          ...(this.relayLife ? { relay: this.relayLife } : {}),
        })
      : undefined;
    if (this.dockerHosts && ruleSetter) this.dockerHosts.onReady = (entry, placement) => this.dockerHostReady(entry, placement);
    this.verifier = options.verifier;
    this.services = new Map((options.services ?? []).map((service) => [service.appId.toLowerCase(), { ...service, appId: service.appId.toLowerCase() }]));
    this.personClients = options.personClients ? new Set(Array.from(options.personClients, (id) => id.toLowerCase())) : null;
    this.grantMs = (options.serviceGrantDays ?? SERVICE_GRANT_DAYS) * 86_400_000;
    this.apiClientId = options.apiClientId?.toLowerCase() ?? null;
    this.ownAudiences = new Set([
      ...(this.apiClientId ? [this.apiClientId, `api://${this.apiClientId}`] : []),
      ...(options.apiIdentifierUris ?? []),
    ].map(normalAudience));
    this.tokenAudienceDeny = new Set((options.tokenAudienceDeny ?? []).map(audienceKey));
    this.serviceImages = new Set(options.serviceImages ?? [this.cloudImage]);
    for (const service of this.services.values()) {
      // A relay token for sand's own API would let the service act as sand: refused at the start.
      if (service.relay && this.ownAudiences.has(normalAudience(service.relay.audience))) {
        throw new Error(`SAND_SERVICES: the relay audience of the service "${service.name}" is the API of sand`);
      }
      // `/relay/<name>` is one path for a service relay and a gateway.
      if (service.relay && this.gateways.has(service.name)) {
        throw new Error(`SAND_GATEWAYS: the gateway "${service.name}" has the name of a service relay in SAND_SERVICES`);
      }
    }
    for (const gateway of this.gateways.values()) {
      if (gateway.auth.kind === "entra" && this.ownAudiences.has(normalAudience(gateway.auth.audience))) {
        throw new Error(`SAND_GATEWAYS: the audience of the gateway "${gateway.name}" is the API of sand`);
      }
      // An agent token for sand's own API would let the gateway act as the sandbox on sand: refused at the start.
      if (gateway.tokenResources?.some((resource) => this.ownAudiences.has(normalAudience(resource)))) {
        throw new Error(`SAND_GATEWAYS: a token resource of the gateway "${gateway.name}" is the API of sand`);
      }
      if (gateway.auth.kind === "sharedKey" && !this.gatewayKeys[gateway.name]) {
        throw new Error(`SAND_GATEWAYS: the gateway "${gateway.name}" needs its key in ${gatewayKeyVariable(gateway.name)}`);
      }
    }
    this.allowedUsers = new Set(Array.from(options.allowedUsers ?? [], (id) => id.toLowerCase()));
    this.adminUsers = new Set(Array.from(options.adminUsers ?? [], (id) => id.toLowerCase()));
    this.sealer = options.sealer;
    this.providers = new Map(options.providers.map((provider) => [provider.name, provider]));
    this.gitHosts = new Map((options.gitHosts ?? []).map((host) => [host.host, host]));
    this.adapters = new Map([...this.providers, ...(options.gitHosts ?? []).map((host) => [host.name, host] as const)]);
    this.gateway = options.gateway;
    this.gatewayUnavailableWaitMs = options.gatewayUnavailableWaitMs ?? GATEWAY_UNAVAILABLE_WAIT_MS;
    this.defaultModels = options.defaultModels ?? [];
    this.maxContextWindow = options.maxContextWindow === undefined ? DEFAULT_MAX_CONTEXT_WINDOW : options.maxContextWindow;
    this.now = options.now ?? (() => new Date());
    this.notifications = new TeamsNotifications({
      store: this.store,
      sealer: this.sealer,
      ...(options.notifyTeamsUrl ? { defaultUrl: options.notifyTeamsUrl } : {}),
      ...(options.notifyHosts ? { allowedHosts: options.notifyHosts } : {}),
      ...(options.notifyDelaySeconds === undefined ? {} : { delaySeconds: options.notifyDelaySeconds }),
      publicUrl: () => this.publicUrl ?? this.lastOrigin,
      now: () => this.now(),
      ...(options.notifyFetch ? { fetch: options.notifyFetch } : {}),
    });
    this.gitList = options.gitRepositories ?? null;
    this.gitRefusals = new RefusalLog(() => this.now());
    this.tokenRefusals = new RefusalLog(() => this.now());
    this.webOrigins = options.webOrigins ?? new Set();
    if (this.sessionStore) this.sessionApi = this.makeSessionApi(this.sessionStore);
    if (this.gateway) this.gateway.onUsage = (usage) => void this.recordUsage(usage);
  }

  /** Install the stores after a deferred writer open. Existing store objects are never replaced. */
  installStores(sessions: SessionStore): void {
    if (this.sessionStore && this.sessionStore !== sessions) throw new Error("the session store is already open");
    if (!this.sessionStore) {
      this.sessionStore = sessions;
      this.sessionApi = this.makeSessionApi(sessions);
    }
  }

  private makeSessionApi(store: SessionStore): SessionApi {
    return new SessionApi(store, {
      ...this.sessionLimits,
      // S5: the end of a session at a limit is in the audit, with the service of the session.
      audit: (entry) => this.store.audit({ at: this.now().toISOString(), ...entry }),
      ...this.sessionStreams,
      // The live states: the cloud provider stops an idle sandbox, and the record says "running" until a read of the states.
      sandboxes: async (userId) => {
        const computers = await this.store.computerSandboxes(userId);
        return (await this.withStates(await this.store.listSandboxes(userId))).map((entry) => ({
          sandboxId: entry.sandboxId,
          name: entry.name,
          backend: entry.backend,
          state: entry.exact,
          harness: entry.cloud?.harness ?? (entry.command?.[0]?.split(/[\\/]/).at(-1) || null),
          via: entry.via ?? null,
          // A record of the cloud backend with no placement: the compute was retired or removed.
          compute: this.cloud && entry.backend === this.cloud.kind ? entry.cloud !== null : undefined,
          ...(computers[entry.sandboxId] ? { computer: computers[entry.sandboxId] } : {}),
        }));
      },
      startBridge: this.sessionLink ? (userId, session) => this.startBridge(this.sessionLink!, userId, session) : this.sessionStreams?.startBridge,
      models: (userId, harness) => this.modelList(userId, harness),
      bridgeRelease: this.sessionStreams?.bridgeRelease ?? (() => this.bridgeRelease()),
      imageRoll: this.sessionStreams?.imageRoll ?? (this.cloud
        ? {
            recipe: IMAGE_VERSION,
            due: (userId, sandboxId) => this.rollDue(userId, sandboxId),
            roll: async (userId, sandboxId) => { await this.rollSandbox(userId, sandboxId, { interrupt: false, waitSeconds: 0 }); },
          }
        : undefined),
      serviceAllowed: (userId, via, app, origin) => this.serviceAllowed(userId, via, app, origin ?? null),
      files: this.sessionFiles,
      sealer: this.sealer,
      keepAliveBackend: this.cloud?.kind,
      keepAlive: this.cloud
        ? async (userId, sandboxId) => {
            const entry = await this.store.getSandbox(userId, sandboxId);
            if (entry) await this.keepAlive(entry);
          }
        : undefined,
    });
  }

  /** The usage writes that are in progress. A test waits for them. */

  private readonly usageWrites = new Set<Promise<void>>();

  /** Wait until each usage record is in the store. */
  async flushUsage(): Promise<void> {
    await Promise.all([...this.usageWrites]);
  }
  /** Sweep due Teams outbox work. The startup and 15-second writer loop call this. */
  async sweepNotifications(): Promise<void> {
    if (!this.sessionStore) return;
    try {
      await this.notifications.sweep(this.sessionStore);
    } catch {
      // Do not log request data or a webhook URL from an outbound failure.
      console.error("Teams notification sweep failed");
    }
  }

  /** A failure here must not break the model request, thus it only makes a log line. */
  private recordUsage(usage: GatewayUsage): Promise<void> {
    const at = this.now().toISOString();
    const sandboxId = usage.peer.startsWith("sandbox:") ? usage.peer.slice("sandbox:".length) : null;
    const write: Promise<void> = (async () => {
      // The service that made the sandbox of the request (docs/service-callers.md), next to the user.
      const via = sandboxId ? ((await this.store.getSandbox(usage.userId, sandboxId))?.via ?? null) : null;
      // The chat session of the sandbox (one agent per sandbox): usage per session and, through the labels, per label.
      const sessionId = sandboxId && this.sessionStore ? await this.sessionStore.chatSessionOnSandbox(usage.userId, sandboxId) : null;
      await this.store.addUsage({
        at,
        userId: usage.userId,
        sandboxId,
        sessionId,
        provider: usage.provider,
        model: usage.model,
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        costUsd: usage.costUsd,
        via,
      });
    })()
      .catch((error) => console.error("cannot write a usage record:", error instanceof Error ? error.message : error))
      .finally(() => this.usageWrites.delete(write));
    this.usageWrites.add(write);
    return write;
  }

  readonly fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const apiPath = url.pathname === "/v1" || url.pathname.startsWith("/v1/");
    const origin = request.headers.get("origin");
    const corsOrigin = apiPath && origin && this.webOrigins.has(origin) ? origin : null;
    if (apiPath && request.method === "OPTIONS") {
      if (!corsOrigin) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": corsOrigin,
          "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers": "authorization, content-type, x-sand-client-version, x-sand-on-behalf-of, last-event-id",
          "access-control-max-age": "600",
          vary: "Origin",
        },
      });
    }
    if (request.signal.aborted) return new Response(null, { status: 499 });
    const response = await this.answer(request);
    try {
      response.headers.set(SERVICE_HEADER, VERSION);
    } catch {
      // The headers of a relayed answer can be read-only.
    }
    if (!corsOrigin) return response;
    const headers = new Headers(response.headers);
    headers.set("access-control-allow-origin", corsOrigin);
    headers.set("access-control-expose-headers", "retry-after, x-sand-version");
    const vary = headers.get("vary");
    if (!vary || !vary.split(",").some((item) => item.trim().toLowerCase() === "origin")) {
      headers.set("vary", vary ? `${vary}, Origin` : "Origin");
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };


  private async answer(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      if (error instanceof HttpError || error instanceof SessionApiError) {
        return json({ error: { code: error.code, message: error.message } }, error.status);
      }
      if (error instanceof SandError) {
        return json({ error: { code: error.code, message: error.message } }, SAND_ERROR_STATUS[error.code]);
      }
      const unavailable = asUnavailable(error);
      if (unavailable) {
        // For example a write during the handoff of the writer role. The client tries again.
        return Response.json(
          { error: { code: "unavailable", message: unavailable.message } },
          { status: 503, headers: { "retry-after": String(unavailable.retryAfterSeconds) } },
        );
      }
      if (isAbortError(error)) {
        console.warn("control plane request aborted: the upstream fetch was canceled");
        return new Response(null, { status: 499 });
      }
      console.error(`control plane request failed: ${error instanceof Error ? error.message : "unknown error"}`);
      return json({ error: { code: "internal", message: "the service has an internal error" } }, 500);
    }

  }

  /** "GET /v1/release": the manifest of the version of this service. "GET /v1/release/<target>": one program. */
  private async releaseRequest(request: Request, url: URL, target: string | undefined, length: number): Promise<Response> {
    // A download ticket replaces the sign-in for one target (see releaseTicket).
    const ticket = url.searchParams.get("ticket");
    if (ticket !== null) {
      let state: { userId: string; target: string; expires: number };
      try {
        state = JSON.parse(await this.sealer.open(ticket, "release"));
        if (!state || typeof state.userId !== "string" || typeof state.expires !== "number" || !Number.isFinite(state.expires)) {
          throw new Error("invalid release ticket");
        }
      } catch {
        throw new HttpError(401, "unauthenticated", "the ticket is not valid");
      }
      if (length !== 3 || state.target !== target) throw new HttpError(401, "unauthenticated", "the ticket is for a different program");
      if (state.expires < this.now().getTime()) {
        throw new HttpError(401, "unauthenticated", "the ticket is too old; get a new command from the page of the control plane");
      }
      await this.requireAllowedUser(state.userId);
    } else {
      this.userOnly(await this.authenticate(request));
    }
    const manifest = length <= 3 ? await this.releases?.manifest(VERSION) : null;
    if (!manifest) {
      throw new HttpError(404, "not_found", length > 3 ? "no such path" : `this control plane has no release of sand ${VERSION}`);
    }
    if (!target) return json(manifest);
    const program = isReleaseTarget(target) ? manifest.targets[target] : undefined;
    const file = program ? await this.releases!.open(VERSION, program.file) : null;
    if (!program || !file) {
      throw new HttpError(404, "not_found", `the release of sand ${VERSION} has no program for "${target}"`);
    }
    return new Response(file.body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(program.size),
        "content-disposition": `attachment; filename="${program.file}"`,
        "x-sand-sha256": program.sha256,
      },
    });
  }

  /**
   * "GET /bridge/v1/program": the chat bridge of the release of this service (version, SHA-256, size, minImage).
   * "GET /bridge/v1/program/file": its bytes. Only a sandbox token: `sand-bridge-start` downloads the bridge at each
   * start and falls back to the bridge of its image (docs/sandbox-updates-and-names.md, part 1).
   * The answer also has `omp` (version, SHA-256, size) when the tool store has the pinned OMP (`OMP_RELEASE`);
   * "GET /bridge/v1/omp/file" gives it. `bundle` (sha256, size, minImage): the same bridge as a JavaScript bundle for
   * the Bun of the image; "GET /bridge/v1/program/bundle" gives it (0.43.0, additive).
   */
  private async bridgeProgram(request: Request, what: "info" | "bridge" | "bundle" | "omp" | null): Promise<Response> {
    if (!what) throw new HttpError(404, "not_found", "no such path");
    const caller = await this.authenticate(request);
    if (caller.kind !== "sandbox") throw new HttpError(403, "forbidden", "only a sandbox can use this path");
    const bridge = (await this.releases?.manifest(VERSION))?.bridge;
    const omp = await this.pinnedOmp();
    if (what === "info") {
      if (!bridge && !omp) throw new HttpError(404, "not_found", `this control plane has no bridge of sand ${VERSION}`);
      return json({
        ...(bridge ? { version: VERSION, sha256: bridge.sha256, size: bridge.size, minImage: bridge.minImage } : {}),
        ...(bridge?.bundle ? { bundle: { sha256: bridge.bundle.sha256, size: bridge.bundle.size, minImage: bridge.bundle.minImage } } : {}),
        ...(omp ? { omp: { version: omp.version, sha256: omp.sha256, size: omp.size } } : {}),
      });
    }
    const program = what === "bridge" ? bridge : what === "bundle" ? bridge?.bundle : omp;
    if (!program) throw new HttpError(404, "not_found", `this control plane has no ${what === "omp" ? "OMP" : `bridge ${what === "bundle" ? "bundle " : ""}`}of sand ${VERSION}`);
    const body = what === "omp" ? await this.releases!.open(toolPath("omp", OMP_RELEASE.version), OMP_FILE) : await this.releases!.open(VERSION, program.file);
    if (!body) throw new HttpError(404, "not_found", `the release store has no ${program.file}`);
    return new Response(body.body, {
      headers: { "content-type": "application/octet-stream", "content-length": String(program.size), "x-sand-sha256": program.sha256 },
    });
  }

  /** The pinned OMP in the tool store. A found copy stays known (a tool version does not change); a missing one is asked again. */
  private ompFound: { file: string; version: string; sha256: string; size: number } | undefined;
  private async pinnedOmp() {
    if (this.ompFound || !this.releases) return this.ompFound ?? null;
    const file = await this.releases.open(toolPath("omp", OMP_RELEASE.version), OMP_FILE).catch(() => null);
    if (!file) return null;
    await file.body.cancel().catch(() => {});
    return (this.ompFound = { file: OMP_FILE, version: OMP_RELEASE.version, sha256: OMP_RELEASE.sha256, size: file.size });
  }

  /** The bridge of the release of this service, for the update of running bridges. Null: none. */
  async bridgeRelease(): Promise<{ version: string; minImage: number } | null> {
    const bridge = (await this.releases?.manifest(VERSION).catch(() => null))?.bridge;
    return bridge ? { version: VERSION, minImage: bridge.minImage } : null;
  }

  /**
   * Make a download ticket for the program of one target. A terminal command
   * ("curl") and a browser download cannot send the Entra token, thus the page
   * gets a ticket. The ticket is sealed and has an end time: the service keeps no memory of it.
   */
  private async releaseTicket(request: Request, target: string): Promise<Response> {
    const caller = await this.authenticate(request);
    const user = this.userOnly(caller);
    const manifest = await this.releases?.manifest(VERSION);
    const program = manifest && isReleaseTarget(target) ? manifest.targets[target] : undefined;
    if (!manifest || !program) {
      throw new HttpError(404, "not_found", `this control plane has no program of sand ${VERSION} for "${target}"`);
    }
    const expires = this.now().getTime() + RELEASE_TICKET_MS;
    const ticket = await this.sealer.seal(JSON.stringify({ userId: user.id, target, expires }), "release");
    await this.audit(caller, "release.ticket", { target, version: VERSION });
    return json({ ticket, expires: new Date(expires).toISOString(), version: VERSION, ...program }, 201);
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const method = request.method;
    if (method === "GET" && url.pathname === "/healthz") {
      return json({ ok: true, sessionStoreReady: this.sessionStore !== undefined });
    }
    // The one-time migration of the owned repositories (slice A2) runs before the first request that can add one.
    await this.gitApprovals();
    if (method === "GET" && url.pathname === "/ready") {
      const status = this.status?.() ?? { ready: true };
      return json({ ...status, sessionStoreReady: this.sessionStore !== undefined }, status.ready ? 200 : 503);
    }
    if (method === "GET" && url.pathname === "/v1/version") {
      return json({ version: VERSION, api: API_VERSION, minClient: this.minClient, image: IMAGE_VERSION, requires: REQUIRES, features: FEATURES });
    }
    if (method === "GET" && url.pathname === "/v1/setup") {
      if (!this.setup) throw new HttpError(404, "not_found", "this control plane does not give the settings of the CLI");
      const { tenantId, clientId, cliClientId, scope = "sand.use" } = this.setup;
      return json({ control: { clientId, tenantId, scope }, entra: { clientId: cliClientId, tenantId } });
    }
    if (this.webApp && (method === "GET" || method === "HEAD")) {
      // The address of the service opens the web app. (Before, "/" was the old page src/web/index.html. It is removed.)
      // The query stays: an old redirect address of a sign-in brings the answer of Entra to the app.
      if (url.pathname === "/") {
        return new Response(null, { status: 302, headers: { location: `${APP_PREFIX}/${url.search}`, "cache-control": "no-cache" } });
      }
      const file = await this.webApp.serve(url.pathname);
      if (file) return file;
    }
    if (this.web && method === "GET" && url.pathname === "/v1/config") {
      const { tenantId, clientId, scope } = this.web;
      return json({ tenantId, clientId, scope });
    }
    if (parts[0] === "gateway") return this.gatewayRequest(request, url);
    if (parts[0] === "git") return this.gitRequest(request, url);
    if (parts[0] === "identity") return this.identityRequest(request, url);
    if (parts[0] === "relay") return this.relayRequest(request, url, parts);
    if (parts[0] === "docker" && parts[1] === "v1" && parts.length === 3 && (parts[2] === "connect" || parts[2] === "use")) {
      if (method !== "POST") throw new HttpError(405, "method_not_allowed", "use POST");
      return parts[2] === "connect" ? this.dockerConnect(request) : this.dockerUse(request);
    }
    if (parts[0] === "docker") throw new HttpError(426, "upgrade_required", "the Docker tunnel is a WebSocket");
    if (parts[0] === "azure") return this.forwardRequest(request, url);
    if (parts[0] === "feeds") return this.feedForward(request, url);
    if (parts[0] === "bridge" && parts[1] === "v1" && parts[2] === "program" && method === "GET") {
      const what = parts.length === 3 ? "info" : parts.length === 4 && parts[3] === "file" ? "bridge" : parts.length === 4 && parts[3] === "bundle" ? "bundle" : null;
      return this.bridgeProgram(request, what);
    }
    if (parts[0] === "bridge" && parts[1] === "v1" && parts[2] === "omp" && method === "GET") {
      return this.bridgeProgram(request, parts.length === 4 && parts[3] === "file" ? "omp" : null);
    }
    if (parts[0] === "bridge") {
      if (!this.sessions) throw new UnavailableError("the session store is not ready");
      // The token of the sandbox of the session. A person cannot use these paths.
      const caller = await this.authenticate(request);
      if (caller.kind !== "sandbox") throw new HttpError(403, "forbidden", "only the bridge in a sandbox can use this path");
      return this.sessions.bridge(request, parts, caller.token.sandboxId, caller.user.id);
    }
    if (parts[0] !== "v1") throw new HttpError(404, "not_found", "no such path");

    // A CLI that is too old gets one clear instruction, not an error from a changed path.
    // The release paths stay open for it: they are how it gets the new version.
    const client = clientVersion(request.headers.get(CLIENT_HEADER));
    if (parts[1] === "release" && method === "GET") return this.releaseRequest(request, url, parts[2], parts.length);
    if (parts[1] === "release" && method === "POST" && parts[3] === "ticket" && parts.length === 4) {
      return this.releaseTicket(request, parts[2]!);
    }
    // The heartbeat and the revoke of the local agent come before the version check: a revoked computer must get 401
    // (then its agent stops) also after an update of the control plane (docs/host-agent.md, section 5).
    const agentSelf = parts[1] === "computers" && parts[2] === "self" && (request.headers.get("authorization") ?? "").startsWith(`Bearer ${COMPUTER_TOKEN_PREFIX}`);
    // The CLI and the control plane must have the same "major.minor" (see `sameRelease`). "sand update" installs the
    // version of the control plane, also an older one.
    if (client && !agentSelf && !sameRelease(client, VERSION)) {
      const older = compareVersions(client, VERSION) < 0;
      throw new HttpError(
        426,
        older ? "client_too_old" : "client_too_new",
        `this control plane is sand ${VERSION}, and this is sand ${client}. The CLI and the control plane must have the same version. Run "sand update".`,
      );
    }
    if (client && !agentSelf && compareVersions(client, this.minClient) < 0) {
      throw new HttpError(
        426,
        "client_too_old",
        `this control plane accepts sand ${this.minClient} or newer, and this is sand ${client}. Run "sand update".`,
      );
    }

    // The one place where a service token is accepted (docs/service-callers.md); `serviceRequest` has its paths.
    const [, area, id, action] = parts;
    const serviceEventRoute = method === "GET" && parts.length === 2 && parts[1] === "events";
    const authenticated = serviceEventRoute
      ? await this.authenticate(request, { services: true, serviceEvents: true })
      : await this.authenticate(request, { services: true });
    if (!this.sessionStore && (area === "sessions" || area === "search" || area === "stream" || area === "events")) {
      throw new UnavailableError("the session store is not ready");
    }
    if (authenticated.kind === "service-feed") {
      if (!this.sessions) throw new HttpError(403, "forbidden", "a service cannot use this path");
      return this.sessions.serviceEvents(request, url, authenticated.service.appId, authenticated.expiresAt);
    }
    const caller = authenticated;
    if (area === "events" && caller.kind !== "service") throw new HttpError(403, "forbidden", "the service event feed is closed to this caller");
    await this.limitOutside(caller, method, area, id);

    // The address that a sandbox uses for this service.
    const origin =
      this.publicUrl ??
      `${request.headers.get("x-forwarded-proto") ?? url.protocol.slice(0, -1)}://${request.headers.get("host") ?? url.host}`;
    this.lastOrigin = origin;
    if (area === "notify") return this.notificationsRequest(request, url, this.userOnly(caller));

    if (caller.kind === "service") return this.serviceRequest(request, url, parts, caller, origin);

    if (area === "computers") return this.computersRequest(request, caller, id, action, method, parts.length);

    if (area === "services") return this.grantRequest(request, caller, id, action, parts.length);

    if (this.sessions && (area === "sessions" || area === "search" || area === "stream")) {
      const user = this.userOnly(caller);
      const answer = await this.sessions.client(request, url, parts, user, this.sandboxHost(caller, user, origin));
      if (answer) return answer;
      throw new HttpError(404, "not_found", "no such path");
    }

    if (area === "me" && method === "GET") {
      return json({
        user: caller.user,
        admin: caller.kind === "user" && this.adminUsers.has(caller.user.id.toLowerCase()),
        sandboxId: caller.kind === "sandbox" ? caller.token.sandboxId : null,
      });
    }

    if (area === "admin") {
      this.requireAdmin(caller);
      if (id === "users" && !action && parts.length === 3 && method === "GET") {
        return json({ users: await this.adminUserList() });
      }
      // The failed Git requests of all users (docs/git.md, "Failed Git requests").
      if (id === "git-failures" && !action && parts.length === 3 && method === "GET") {
        return json({ failures: await this.gitFailures(url, null) });
      }
      if (id === "users" && action && parts.length === 4 && method === "PUT") {
        return json({ user: await this.putAdminUser(caller, action, await body(request)) });
      }
      // The provider login of an agent owner (docs/agent-host.md, section 12.1): `sand admin agent-login`.
      if (id === "agent-logins" && action && parts.length >= 4 && parts.length <= 6) {
        const name = decodeURIComponent(action);
        if (!this.hostOf(name)) throw new HttpError(404, "not_found", `the identity "${name}" is not in the list of an agent host`);
        const owner: User = { id: `${AGENT_OWNER_PREFIX}${name}`, tenant: this.agents?.tenantId ?? "", login: `${AGENT_OWNER_PREFIX}${name}` };
        await this.store.upsertUser(owner);
        const answer = await this.loginsRequest(request, caller, owner, parts[4], parts[5], method);
        if (answer) return answer;
      }
      throw new HttpError(404, "not_found", "no such path");
    }

    if (area === "models" && !id && method === "GET") {
      const user = this.userOnly(caller);
      const harness = url.searchParams.get("harness") || "omp";
      const list = await this.modelList(user.id, harness);
      // A harness with no list of the control plane: an empty list with no error. The harness keeps its own models.
      return json(list ?? { harness, models: [], providers: [], default: null });
    }

    // The failed Git requests of the caller (docs/git.md, "Failed Git requests").
    if (area === "git-failures" && !id && method === "GET") {
      return json({ failures: await this.gitFailures(url, this.userOnly(caller).id) });
    }

    if (area === "git-access" || area === "git-grants") return this.gitAccessRequest(request, url, caller, area, id, parts.length);

    if (area === "repositories" && id === "check" && !action && parts.length === 3 && method === "GET") {
      return json(await this.checkRepository(this.userOnly(caller), url.searchParams.get("repo")));
    }
    if (area === "repositories" && !id && method === "GET") {
      return json(await this.repositories(this.userOnly(caller)));
    }

    if (area === "logins") {
      const answer = await this.loginsRequest(request, caller, this.userOnly(caller), id, action, method);
      if (answer) return answer;
    }

    if (area === "gateways") return this.gatewaysRequest(request, caller, id, action, method, parts.length);

    if (area === "usage" && !id && method === "GET") {
      return this.usageRead(url, this.userOnly(caller).id);
    }

    if (area === "identities" && !id && method === "GET") {
      const user = this.userOnly(caller);
      const identities = (this.agents?.settings.identities ?? [])
        .filter((identity) => canUse(identity, user))
        .map(({ name, blueprint, clientId, local }) => ({ name, blueprint, clientId, local }));
      return json({ identities });
    }

    if (area === "link" && !id && method === "GET") {
      return json({ endpoint: this.linkEndpoint ?? null });
    }

    // The feed catalog of the deployment (docs/package-feeds.md): names, kinds, URLs; no secret name, no client ID.
    if (area === "feeds" && !id && method === "GET") {
      this.userOnly(caller);
      return json({ feeds: catalogView(this.feeds) });
    }

    if (area === "sandboxes" && !id && method === "GET") {
      const user = this.userOnly(caller);
      const keep = sandboxFilter(url);
      return json({
        sandboxes: (await this.withStates((await this.store.listSandboxes(user.id)).filter(keep))).map((entry) => this.view(entry)),
        terminals: this.linkEndpoint !== undefined,
        cloud: this.cloud ? { backend: this.cloud.kind, image: this.cloudImage, location: this.cloudLocation } : null,
      });
    }
    if (area === "sandboxes" && !id && method === "POST") {
      return json({ sandbox: this.view(await this.createSandbox(caller, origin, await body(request))) }, 201);
    }

    if (area === "sandboxes" && id) {
      if (action === "token" && method === "POST") {
        // A CLI of version 0.4.0 sends no body.
        const input = await body(request).catch(() => ({}) as Record<string, unknown>);
        return json(
          await this.issueToken(caller, id, origin, {
            fresh: input.fresh === true,
            proxy: typeof input.proxy === "string" ? input.proxy : null,
            held: typeof input.held === "string" && /^[0-9a-f]{64}$/.test(input.held) ? input.held : null,
          }),
          201,
        );
      }
      if (action === "feeds" && method === "GET" && parts.length === 4) {
        // `sand feeds`: the effective feed set of the sandbox, with each rule (no header), the credential kind (never
        // the value) and the egress hosts (docs/package-feeds.md, section 5.2).
        const user = this.userOnly(caller);
        const entry = await this.store.getSandbox(user.id, id);
        if (!entry) throw new HttpError(404, "not_found", "no such sandbox");
        return json(await this.sandboxFeeds(entry));
      }
      if (!action && method === "GET") {
        const user = this.userOnly(caller);
        const entry = await this.store.getSandbox(user.id, id);
        if (!entry) throw new HttpError(404, "not_found", "no such sandbox");
        this.states = undefined;
        return json({ sandbox: this.view((await this.withStates([entry]))[0]!) });
      }
      if (action === "exec" && method === "POST") {
        const user = this.userOnly(caller);
        const input = await body(request);
        const argv = input.argv;
        if (!Array.isArray(argv) || argv.length === 0 || !argv.every((part) => typeof part === "string")) {
          throw new HttpError(400, "invalid", '"argv" must be a list of texts');
        }
        const result = await this.whenRunning(caller, user, id, ({ backend, placement }) =>
          backend.exec(placement, {
            argv: argv as string[],
            cwd: typeof input.cwd === "string" ? input.cwd : undefined,
            env: isTextMap(input.env) ? input.env : undefined,
            stdin: typeof input.stdin === "string" ? new Uint8Array(Buffer.from(input.stdin, "base64")) : undefined,
            timeoutMs: typeof input.timeoutMs === "number" ? input.timeoutMs : undefined,
          }),
        );
        return json({
          exitCode: result.exitCode,
          stdout: Buffer.from(result.stdout).toString("base64"),
          stderr: Buffer.from(result.stderr).toString("base64"),
        });
      }
      if (action === "file" && (method === "PUT" || method === "GET")) {
        const user = this.userOnly(caller);
        const path = url.searchParams.get("path");
        if (!path) throw new HttpError(400, "invalid", 'the address needs a "path"');
        if (method === "GET") {
          const data = await this.whenRunning(caller, user, id, ({ backend, placement }) => backend.getFile(placement, path));
          return new Response(data, { headers: { "content-type": "application/octet-stream" } });
        }
        const mode = Number(url.searchParams.get("mode") ?? Number.NaN);
        const data = new Uint8Array(await request.arrayBuffer());
        await this.whenRunning(caller, user, id, ({ backend, placement }) => backend.putFile(placement, path, data, Number.isInteger(mode) ? mode : undefined));
        return json({ ok: true });
      }
      if (action === "activity" && method === "GET" && parts.length === 4) {
        // The activity timeline of the sandbox (docs/web.md). The rows of the person only; a sandbox that a create
        // makes now has rows before its record, thus no record gives the rows (or none), not 404.
        const user = this.userOnly(caller);
        const after = Number(url.searchParams.get("after") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? ACTIVITY_PAGE);
        if (!Number.isInteger(after) || after < 0) throw new HttpError(400, "invalid", '"after" must be a whole number, 0 or more');
        if (!Number.isInteger(limit) || limit < 1) throw new HttpError(400, "invalid", '"limit" must be a whole number, 1 or more');
        const events = await this.store.listActivity(user.id, id, after, Math.min(limit, ACTIVITY_PAGE));
        return json({ events, next: events.at(-1)?.seq ?? after });
      }
      if (action === "keep" && method === "PUT") {
        // `sand keep`: the automatic retirement skips the sandbox (true) or not (false).
        const user = this.userOnly(caller);
        const input = await body(request);
        if (typeof input.keep !== "boolean") throw new HttpError(400, "invalid", '"keep" must be true or false');
        const entry = await this.store.getSandbox(user.id, id);
        if (!entry) throw new HttpError(404, "not_found", "no such sandbox");
        if (!entry.cloud) throw new HttpError(409, "conflict", `the sandbox "${entry.name}" has no cloud placement; only cloud sandboxes retire`);
        const next: SandboxEntry = { ...entry, cloud: { ...entry.cloud, keep: input.keep } };
        if (!input.keep) delete next.cloud!.keep;
        await this.store.putSandbox(next);
        await this.audit(caller, "sandbox.keep", { sandboxId: id, keep: input.keep });
        return json({ sandbox: this.view((await this.withStates([next]))[0]!) });
      }
      if (action === "roll" && method === "PUT") {
        // `sand roll --hold` / `--allow`: the control plane does (not) move the sandbox to a new image by itself.
        const user = this.userOnly(caller);
        const input = await body(request);
        if (typeof input.hold !== "boolean") throw new HttpError(400, "invalid", '"hold" must be true or false');
        const entry = await this.store.getSandbox(user.id, id);
        if (!entry) throw new HttpError(404, "not_found", "no such sandbox");
        if (!entry.cloud) throw new HttpError(409, "conflict", `the sandbox "${entry.name}" has no cloud placement; only cloud sandboxes move to a new image`);
        const next: SandboxEntry = { ...entry, cloud: { ...entry.cloud, holdRoll: input.hold } };
        if (!input.hold) delete next.cloud!.holdRoll;
        await this.store.putSandbox(next);
        await this.audit(caller, "sandbox.roll.hold", { sandboxId: id, hold: input.hold });
        return json({ sandbox: this.view((await this.withStates([next]))[0]!) });
      }
      if (action === "roll" && method === "POST") {
        // `sand roll`: new compute on the current image now (after the turn, or with an interrupt).
        const user = this.userOnly(caller);
        const input = await body(request).catch(() => ({}) as Record<string, unknown>);
        const entry = await this.store.getSandbox(user.id, id);
        if (!entry || !this.cloud || entry.backend !== this.cloud.kind) throw new HttpError(404, "not_found", "no such cloud sandbox");
        const wait = typeof input.waitSeconds === "number" && Number.isFinite(input.waitSeconds) ? Math.min(Math.max(input.waitSeconds, 0), 3600) : undefined;
        return json({ ...(await this.rollSandbox(user.id, id, { interrupt: input.interrupt === true, waitSeconds: wait })), image: IMAGE_VERSION });
      }
      if (action === "retire" && method === "POST") {
        const user = this.userOnly(caller);
        const input = await body(request).catch(() => ({}) as Record<string, unknown>);
        const wait = typeof input.waitSeconds === "number" && Number.isFinite(input.waitSeconds) ? Math.min(Math.max(input.waitSeconds, 0), 3600) : undefined;
        return json(await this.retireSandbox(caller, user, id, origin, { interrupt: input.interrupt === true, waitSeconds: wait }));
      }
      if (action === "release" && method === "POST") {
        // Before a move: the final checkpoint of the chat session, then its harness stops (docs/session-state.md, section 5).
        const user = this.userOnly(caller);
        if (!(await this.store.getSandbox(user.id, id))) throw new HttpError(404, "not_found", "no such sandbox");
        if (!this.sessions) throw new HttpError(501, "not_implemented", "this control plane has no sessions");
        const input = await body(request).catch(() => ({}) as Record<string, unknown>);
        const wait = typeof input.waitSeconds === "number" && Number.isFinite(input.waitSeconds) ? Math.min(Math.max(input.waitSeconds, 0), 3600) : undefined;
        const released = await this.sessions.releaseSandbox(user.id, id, { interrupt: input.interrupt === true, abort: input.abort === true, waitSeconds: wait });
        await this.audit(caller, input.abort === true ? "sandbox.release_abort" : "sandbox.release", { sandboxId: id, ...released });
        return json(released);
      }
      if ((action === "stop" || action === "start") && method === "POST") {
        const user = this.userOnly(caller);
        const input = await body(request).catch(() => ({}) as Record<string, unknown>);
        // A sandbox on a computer of the local agent (docs/host-agent.md, section 7): the agent starts or stops it.
        const computerId = await this.store.computerOfSandbox(user.id, id);
        if (computerId) {
          if (action === "start") await this.startComputerSandbox(caller, user, id, computerId);
          else await this.stopComputerSandbox(caller, user, id, computerId);
          const changed = await this.store.getSandbox(user.id, id);
          return json({ sandbox: changed ? this.view(changed) : null });
        }
        // A start of a retired sandbox makes new compute; the control plane prepares it, and the bridge restores.
        // New compute in progress (a queued prompt brought the sandbox back): the start waits for it.
        const entry = action === "start" ? await this.store.getSandbox(user.id, id) : null;
        if (entry?.state === "retired" || (action === "start" && this.recreating.has(`${user.id}/${id}`))) {
          await this.recreateSandbox(caller, user, id, origin, entry?.cloud?.harness ?? "omp", async () => {});
          const started = await this.store.getSandbox(user.id, id);
          return json({ sandbox: started ? this.view(started) : null });
        }
        return json({ sandbox: this.view(await this.changeState(caller, user, id, action, input.prepare === true ? origin : null)) });
      }
      if (action === "placement" && method === "DELETE") {
        const user = this.userOnly(caller);
        const removed = await this.removePlacement(caller, user, id, url.searchParams.get("keepState") === "1");
        return json({ removed });
      }
      if (action === "terminal" && method === "POST") {
        const user = this.userOnly(caller);
        const entry = await this.terminalEntry(user.id, id);
        // A cloud sandbox that sleeps cannot accept a connection: start it first. A person who opens a terminal
        // asks for the sandbox, thus this starts also a sandbox that the person stopped.
        if (entry.cloud && this.cloud) await this.ensureRunning(caller, user, id, origin, { startStopped: true });
        // The ticket is the permission for one terminal, thus the audit event is here.
        await this.store.audit({
          at: this.now().toISOString(),
          actor: `user:${user.id}`,
          action: "terminal.open",
          detail: { sandboxId: id, via: "web" },
        });
        const ticket = await this.sealer.seal(
          JSON.stringify({ userId: user.id, sandboxId: id, expires: this.now().getTime() + TERMINAL_TICKET_MS }),
          "terminal",
        );
        return json({ ticket }, 201);
      }
      if (!action && method === "PUT") {
        return json({ sandbox: await this.putSandbox(caller, id, await body(request)) });
      }
      if (!action && method === "PATCH") {
        const user = this.userOnly(caller);
        return json({ sandbox: await this.patchSandbox(caller, user, id, await body(request)) });
      }
      if (!action && method === "DELETE") {
        return json({ revoked: await this.deleteSandbox(caller, this.userOnly(caller), id) });
      }
    }

    throw new HttpError(404, "not_found", "no such path");
  }

  private async notificationsRequest(request: Request, url: URL, user: User): Promise<Response> {
    const method = request.method;
    if (method === "GET" && url.pathname === "/v1/notify") return json(await this.notifications.settings(user.id));
    if (method === "PUT" && url.pathname === "/v1/notify/teams") {
      const input = await body(request);
      if (input.url !== undefined && typeof input.url !== "string") throw new HttpError(400, "invalid_notify_config", '"url" must be a string');
      try {
        return json(await this.notifications.set(user.id, {
          ...(typeof input.url === "string" ? { url: input.url } : {}), events: input.events, text: input.text,
        }));
      } catch (error) {
        if (error instanceof NotifyConfigurationError) throw new HttpError(400, "invalid_notify_config", error.message);
        throw error;
      }
    }
    if (method === "DELETE" && url.pathname === "/v1/notify/teams") {
      return json(await this.notifications.remove(user.id));
    }
    if (method === "POST" && url.pathname === "/v1/notify/teams/test") {
      try {
        return json(await this.notifications.sendTest(user.id));
      } catch (error) {
        if (error instanceof NotifyDeliveryError) throw new HttpError(502, "notify_failed", error.message);
        if (error instanceof NotifyConfigurationError) throw new HttpError(409, "notify_not_configured", error.message);
        throw error;
      }
    }
    throw new HttpError(404, "not_found", "no such path");
  }

  /**
   * The models that a person can select for a harness (0.9.3). Only OMP uses the model gateway; for a different
   * harness the control plane knows no list (null), and the harness keeps its own models.
   */
  async modelList(userId: string, harness: string): Promise<ModelList | null> {
    if (harness !== "omp" || !this.gateway?.models) return null;
    const logins = await this.gatewayLogins(userId);
    if (logins.length === 0) {
      return {
        harness, models: [], providers: [], default: null,
        error: 'You have no valid model login. Sign in to a model provider on the Settings page, or run "sand login github-copilot".',
      };
    }
    const catalog = await this.gateway.models!(userId, logins);
    const providers = logins.map(({ provider }) => {
      const error = catalog.errors.find((entry) => entry.provider === provider)?.message;
      return { id: provider, source: catalog.source[provider] ?? "bundled", ...(error ? { error } : {}) } as ModelList["providers"][number];
    });
    // The list has all models, also the Claude models before the 5 family: a person can select them. defaultModel never
    // selects them while a current model is available.
    const models = catalog.models.map((model) => ({ id: model.id, provider: model.provider, label: model.label }));
    const list: ModelList = { harness, models, providers, default: defaultModel(models.map((model) => model.id), this.defaultModels) };
    if (models.length === 0) {
      const reasons = providers.filter((entry) => entry.error).map((entry) => `${entry.id}: ${entry.error}`);
      list.error = `Your model logins give no model that you can use.${reasons.length ? ` ${reasons.join("; ")}.` : ""} Ask the administrator of your Copilot policy to enable a model, or sign in to a different provider.`;
    }
    return list;
  }

  /** The valid model logins of a person for the gateway. It refreshes the due logins first. */
  private async gatewayLogins(userId: string): Promise<GatewayLogin[]> {
    const logins: GatewayLogin[] = [];
    let credentials = await this.store.listCredentials(userId);
    // The service can sleep when there are no requests (scale to zero), and then
    // the timer does not run. Thus a request refreshes the due logins of its caller first.
    const due = credentials.filter((credential) => this.isDue(credential));
    if (due.length > 0) {
      // During a handoff this instance cannot write. A due login is refreshed before it expires,
      // thus the current login still works: use it, and the writer refreshes it later.
      await Promise.all(due.map((credential) => this.refreshOne(credential.userId, credential.provider).catch((error) => {
        if (!asUnavailable(error)) throw error;
      })));
      credentials = await this.store.listCredentials(userId);
    }
    for (const credential of credentials) {
      if (credential.status !== "ok" || !this.providers.has(credential.provider)) continue;
      const context = `${credential.userId}/${credential.provider}`;
      logins.push({
        provider: credential.provider,
        login: JSON.parse(await this.sealer.open(credential.sealed, context)),
        version: credential.updatedAt,
      });
    }
    return logins;
  }

  /**
   * A model request of a sandbox (or of an engineer). The path after
   * "/gateway" goes to the gateway together with the logins of the caller.
   */
  private async gatewayRequest(request: Request, url: URL): Promise<Response> {
    if (!this.gateway) throw new HttpError(404, "not_found", "this service has no model gateway");
    this.gatewayActive++;
    let counted = true;
    const finish = () => {
      if (!counted) return;
      counted = false;
      this.gatewayActive--;
    };
    try {
      const response = await this.gatewayForward(request, url);
      if (!response.body) {
        finish();
        return response;
      }
      // Count the request until its answer stream ends: a shutdown waits for model answers (serve.ts).
      const source = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await source.read();
            if (done) {
              finish();
              controller.close();
            } else {
              controller.enqueue(value);
            }
          } catch (error) {
            finish();
            controller.error(error);
          }
        },
        cancel(reason) {
          finish();
          return source.cancel(reason);
        },
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: new Headers(response.headers) });
    } catch (error) {
      finish();
      if (asUnavailable(error)) {
        // The agent harness retries an answer that it knows as temporary. Say "503 Service Unavailable" in words.
        return Response.json(
          { error: { code: "unavailable", type: "service_unavailable", message: "503 Service Unavailable: the Sand control plane is restarting; try again" } },
          { status: 503, headers: { "retry-after": "2" } },
        );
      }
      throw error;
    }
  }

  /** The model requests in progress, with their answer streams. */
  get activeGatewayRequests(): number {
    return this.gatewayActive;
  }

  /** A read that fails because the database is in a handoff: wait and try again, for a short time. */
  private async whileUnavailable<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const until = Date.now() + this.gatewayUnavailableWaitMs;
    for (let delay = 250; ; delay = Math.min(delay * 2, 2000)) {
      try {
        return await work();
      } catch (error) {
        if (!asUnavailable(error) || signal.aborted || Date.now() + delay > until) throw error;
        await Bun.sleep(delay);
      }
    }
  }

  private async gatewayForward(request: Request, url: URL): Promise<Response> {
    const { caller, logins } = await this.whileUnavailable(request.signal, async () => {
      const caller = await this.authenticate(request);
      return { caller, logins: await this.gatewayLogins(caller.user.id) };
    });
    if (logins.length === 0) {
      throw new HttpError(409, "needs_login", 'no provider login is valid; run "sand login <provider>"');
    }
    // S5: a model request of the agent of a sandbox counts as a turn of its chat session. A session that ended at a
    // limit, or that passes one now, gets no more model requests (docs/control-plane.md, "Session deadline and turn limit").
    if (caller.kind === "sandbox" && request.method === "POST" && this.sessionApi) {
      const ended = await this.sessionApi.modelTurn(caller.user.id, caller.token.sandboxId);
      if (ended) {
        throw new HttpError(403, ended.reason, ended.reason === "deadline"
          ? "the session of this sandbox reached its deadline; the control plane ended it"
          : "the session of this sandbox reached its turn limit; the control plane ended it");
      }
    }
    const inner = new URL(url.pathname.slice("/gateway".length) + url.search, url.origin);
    const headers = new Headers(request.headers);
    // The sandbox token stops here. It must not go to a provider.
    for (const name of TOKEN_HEADERS) headers.delete(name);
    const peer = caller.kind === "sandbox" ? `sandbox:${caller.token.sandboxId}` : `user:${caller.user.id}`;
    // Read the body before the hand-over. A request that passes its body stream to a
    // second Request got no answer for some large bodies behind the Azure ingress.
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const data = hasBody ? await request.arrayBuffer() : undefined;
    return this.gateway!.handle(
      caller.user.id,
      logins,
      new Request(inner.href, { method: request.method, headers, body: data, signal: request.signal }),
      peer,
    );
  }

  /**
   * A token request of a sandbox for its agent identity. The format is that of
   * the managed identity endpoint of Azure App Service (IDENTITY_ENDPOINT and
   * IDENTITY_HEADER), thus the Azure CLI and the Azure SDKs use it with no change.
   * The sandbox token is the value of the header.
   */
  private async identityRequest(request: Request, url: URL): Promise<Response> {
    if (request.method !== "GET" || url.pathname !== "/identity/token") throw new HttpError(404, "not_found", "no such path");
    const header = request.headers.get("x-identity-header") ?? "";
    const caller = header.startsWith(EGRESS_TICKET_PREFIX) ? await this.egressCaller(header, request) : await this.sandboxCaller(header);
    const resource = url.searchParams.get("resource") ?? "";
    if (!resourceScope(resource)) throw new HttpError(400, "invalid", 'the address needs a "resource", for example "https://management.azure.com"');
    // An agent gets no token for sand's own API: with it the agent could call sand as a person or a service.
    if (this.ownAudiences.has(normalAudience(resource))) throw new HttpError(403, "forbidden", "a sandbox gets no token for the API of sand");
    for (const name of ["principal_id", "object_id", "mi_res_id", "msi_res_id"]) {
      if (url.searchParams.has(name)) throw new HttpError(400, "invalid", `"${name}" is not possible: a sandbox has one identity`);
    }
    const { entry, identity } = await this.sandboxIdentity(caller);
    const clientId = url.searchParams.get("client_id");
    if (clientId && clientId.toLowerCase() !== identity.clientId.toLowerCase()) {
      throw new HttpError(403, "forbidden", `the identity of this sandbox is "${identity.name}" (${identity.clientId})`);
    }
    await this.checkAudience(caller, identity, resource, true, "identity");
    // The credentials stay outside the sandbox: the sandbox gets a placeholder, and the forward path adds the real token.
    const token = this.outside(entry)
      ? placeholderToken({ tenantId: this.agents!.tenantId, clientId: identity.clientId, resource, now: this.now() })
      : await this.agentToken(caller, identity, resource, "identity");
    return Response.json(
      {
        access_token: token.accessToken,
        expires_on: String(token.expiresOn),
        resource,
        token_type: "Bearer",
        client_id: identity.clientId,
      },
      { headers: { "cache-control": "no-store" } },
    );
  }

  /** The record and the agent identity of the sandbox, with the checks of each token request. */
  private async sandboxIdentity(caller: Extract<Caller, { kind: "sandbox" }>): Promise<{ entry: SandboxEntry; identity: AgentIdentity }> {
    const entry = await this.store.getSandbox(caller.user.id, caller.token.sandboxId);
    if (!entry?.identity) throw new HttpError(403, "no_identity", "this sandbox has no agent identity");
    const identity = this.usableIdentity(caller.user, entry.identity, entry.via ?? null);
    if (!identity.local && !this.isCloud(entry)) {
      throw new HttpError(403, "forbidden", `only a cloud sandbox of the control plane can use the identity "${identity.name}"`);
    }
    return { entry, identity };
  }

  /**
   * The token audience rule (docs/agent-identity.md, "Token audiences"): SAND_TOKEN_AUDIENCE_DENY, then `tokenAudiences`
   * of the identity. A refusal is a 403 and an audit row `token.refused`, one for each sandbox, identity and audience in
   * an hour. `requested`: the resource of the request (else the `aud` of a token, where only the deny lists apply).
   */
  private async checkAudience(caller: Extract<Caller, { kind: "sandbox" }>, identity: AgentIdentity, audience: string, requested: boolean, via: string): Promise<void> {
    const reason = audienceRefusal(identity, audience, this.tokenAudienceDeny, requested);
    if (!reason) return;
    const sandboxId = caller.token.sandboxId;
    if (this.tokenRefusals.shouldRecord(`${caller.user.id}/${sandboxId}`, `${identity.name} ${audienceKey(audience)}`, reason)) {
      await this.audit(caller, "token.refused", {
        sandboxId,
        identity: identity.name,
        audience,
        reason,
        ...(via === "identity" ? {} : { via }),
      });
    }
    const why = reason === "deployment_deny"
      ? "the deployment denies this audience to each sandbox (SAND_TOKEN_AUDIENCE_DENY)"
      : reason === "identity_deny"
        ? `the identity "${identity.name}" denies this audience (tokenAudiences.deny)`
        : `the identity "${identity.name}" allows only its listed audiences (tokenAudiences.allow)`;
    throw new HttpError(403, "token_audience", `no token for the audience "${audience}": ${why}`);
  }

  /** A token of the agent identity from Entra. One audit event for each new token, not for each request. */
  private async agentToken(caller: Extract<Caller, { kind: "sandbox" }>, identity: AgentIdentity, resource: string, via: string) {
    await this.checkAudience(caller, identity, resource, true, via);
    let token;
    try {
      token = await this.agents!.tokens.token(identity, resource);
    } catch (error) {
      if (!(error instanceof AgentTokenError)) throw error;
      throw new HttpError(502, "identity", error.message);
    }
    // Also by the audience of the token itself: a resource name that Entra maps to sand's API gives no token.
    const audience = tokenAudience(token.accessToken);
    if (audience && this.ownAudiences.has(normalAudience(audience))) throw new HttpError(403, "forbidden", "a sandbox gets no token for the API of sand");
    // A resource name that Entra maps to a denied app gives no token either (the token is dropped, never sent).
    if (audience) await this.checkAudience(caller, identity, audience, false, via);
    const now = this.now().getTime();
    if (this.agentTokenPrunedAt === 0 || now - this.agentTokenPrunedAt >= AGENT_TOKEN_CACHE_SWEEP_MS) {
      this.agentTokenPrunedAt = now;
      for (const [cachedKey, expiresOn] of this.agentTokens) {
        if (expiresOn * 1000 <= now) this.agentTokens.delete(cachedKey);
      }
    }
    const sandboxId = caller.token.sandboxId;
    const key = `${caller.user.id}/${sandboxId} ${resource}`;
    if (this.agentTokens.get(key) !== token.expiresOn) {
      this.agentTokens.set(key, token.expiresOn);
      await this.audit(caller, "identity.token", {
        sandboxId,
        identity: identity.name,
        resource,
        expires: new Date(token.expiresOn * 1000).toISOString(),
        ...(via === "identity" ? {} : { via }),
      });
    }
    return token;
  }


  /**
   * An Azure request of a sandbox with the credentials outside. The egress proxy sent it here
   * with the sandbox token, and with the original host and target in the forward headers.
   * The service sends it to the host with the token of the agent identity, and it streams the answer back.
   */
  private async forwardRequest(request: Request, url: URL): Promise<Response> {
    if (url.pathname !== "/azure/forward" && !url.pathname.startsWith("/azure/forward/")) {
      throw new HttpError(404, "not_found", "no such path");
    }
    const caller = await this.authenticate(request);
    if (caller.kind !== "sandbox") throw new HttpError(403, "forbidden", "only a sandbox can use the forward path");
    const { entry, identity } = await this.sandboxIdentity(caller);
    // Only the egress proxy has the sandbox token of a sandbox with the credentials outside.
    // Thus the service trusts the forward headers of the proxy of that sandbox.
    const mode = this.proxyMode(entry);
    if (!mode) throw new HttpError(403, "forbidden", "only a sandbox with the credentials outside can use the forward path");
    const headers = mode === "cloud" ? this.cloud!.requestRules!.forwardHeaders : LOCAL_FORWARD_HEADERS;
    const original = request.headers.get(headers.host);
    if (!original) throw new HttpError(400, "invalid", "the request has no original host; only the egress proxy can send it");
    const host = forwardHost(original);
    if (!host) throw new HttpError(403, "forbidden", `the forward path does not serve the host "${original.slice(0, 100)}"`);
    const target = forwardUrl(host, request.headers.get(headers.target));
    if (!target) throw new HttpError(400, "invalid", "the request has no valid original path");

    const method = request.method.toUpperCase();
    let body: ArrayBuffer | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const tooLarge = () => new HttpError(413, "too_large", "the request body is too large");
      if (Number(request.headers.get("content-length") ?? 0) > FORWARD_BODY_LIMIT) throw tooLarge();
      body = await request.arrayBuffer();
      if (body.byteLength > FORWARD_BODY_LIMIT) throw tooLarge();
    }
    const token = await this.agentToken(caller, identity, FORWARD_HOSTS[host]!, "forward");
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      await this.audit(caller, "azure.write", { sandboxId: entry.sandboxId, identity: identity.name, method, host, path: target.pathname });
    }
    let answer: Response;
    try {
      answer = await this.forwardFetch(target, {
        method,
        headers: forwardRequestHeaders(request.headers, token.accessToken, [headers.host, headers.target]),
        body,
        redirect: "manual",
      });
    } catch (error) {
      throw new HttpError(502, "upstream", `the request to ${host} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return new Response(method === "HEAD" ? null : answer.body, {
      status: answer.status,
      statusText: answer.statusText,
      headers: forwardResponseHeaders(answer.headers),
    });
  }

  /**
   * A feed request of a sandbox (docs/package-feeds.md, section 4.1). The egress layer matched a feed route (the real
   * host, a path prefix of the feed, any method) and sent the request here with the sandbox token and the original
   * host and target. The service checks that the feed is in the effective set of the sandbox, adds the credential of
   * the owner of the work, sends the request, and streams the answer back. It does not follow a redirect: the client
   * gets it, and fetches a signed content URL with no Sand credential. A refusal is a `sand:` text with no token detail.
   */
  private async feedForward(request: Request, url: URL): Promise<Response> {
    const fromHost = url.pathname === DOCKER_HOST_FEED_PATH;
    if (!fromHost && url.pathname !== "/feeds/forward") throw new HttpError(404, "not_found", "no such path");
    let caller: Extract<Caller, { kind: "sandbox" }>;
    let entry: SandboxEntry | null;
    if (fromHost) {
      // The feed rules of a Docker host (docs/package-feeds.md, "The Docker host"): the agent sandbox, with its feeds.
      ({ caller, entry } = await this.dockerHostFeedCaller(request));
    } else {
      const authenticated = await this.authenticate(request);
      if (authenticated.kind !== "sandbox") throw new HttpError(403, "forbidden", "only a sandbox can use the feed path");
      caller = authenticated;
      entry = await this.store.getSandbox(caller.user.id, caller.token.sandboxId);
    }
    // Only the egress layer has the sandbox token of a sandbox with the credentials outside, thus the service trusts
    // the forward headers of that sandbox (as on /azure/forward).
    const mode = entry ? this.proxyMode(entry) : null;
    if (!entry || !mode) throw new HttpError(403, "forbidden", "only a sandbox with the credentials outside can use the feed path");
    // The audit rows of a request of the Docker host name the agent sandbox, and say where the request came from.
    const via = fromHost ? { from: "docker-host", dockerHost: entry.cloud?.dockerHost?.ref ?? null } : {};
    const names = mode === "cloud" ? this.cloud!.requestRules!.forwardHeaders : LOCAL_FORWARD_HEADERS;
    const original = (request.headers.get(names.host) ?? "").trim().toLowerCase().replace(/:443$/, "").replace(/\.$/, "");
    const rawTarget = request.headers.get(names.target);
    if (!original || !rawTarget) throw new HttpError(400, "invalid", "the request has no original host or path; only the egress layer can send it");
    const target = feedTarget(original, rawTarget);
    if (!target) throw new HttpError(400, "invalid", "the request has no valid original host and path");

    const method = request.method.toUpperCase();
    const { feeds, leftOut } = await this.feedsOf(entry);
    const feed = feedFor(feeds, target.hostname, target.pathname);
    if (!feed) {
      // A feed of the catalog that this sandbox does not get (a refusal route), or no feed at all.
      const known = catalogFeedFor(this.feeds, target.hostname, target.pathname);
      const why = known ? leftOut.find((item) => item.name === known.name)?.reason : undefined;
      await this.feedAudit(caller, entry, known?.name ?? target.hostname, "feed.refused", { reason: "not in the feeds of the sandbox", host: target.hostname, path: target.pathname, method, ...via });
      return feedRefusal(403, [
        known
          ? `sand: This sandbox does not get the package feed "${known.name}"${why ? ` (${why})` : ""}.`
          : `sand: This sandbox has no package feed for ${target.hostname}${target.pathname}.`,
        "sand: Run \"sand feeds <sandbox>\" outside the sandbox to see its feeds.",
        FEED_GO_AROUND,
      ]);
    }
    const name = feed.entry.name;
    const methods = feedMethods(feed.entry);
    if (!methods.includes(method)) {
      // Every method on the paths of the feed comes here (the egress rule matches all), so Sand answers, not the feed.
      await this.feedAudit(caller, entry, name, "feed.refused", { reason: "method", method, path: target.pathname, ...via }, method);
      return feedRefusal(405, [`sand: The feed "${name}" is read only in Sand: ${method} is not permitted. Publish is not supported yet.`, FEED_GO_AROUND], { allow: methods.join(", ") });
    }
    const credential = await this.feedCredential(entry, feed);
    if ("lines" in credential) {
      await this.feedAudit(caller, entry, name, "feed.refused", { reason: "no credential", credential: feed.credential, ...via });
      return feedRefusal(credential.status, credential.lines);
    }
    const headers = forwardRequestHeaders(request.headers, credential.token, [names.host, names.target, ...FEED_DROP_HEADERS]);
    if (feed.entry.form === "basic") headers.set("authorization", `Basic ${Buffer.from(`${credential.username ?? "sand"}:${credential.token}`).toString("base64")}`);
    let answer: Response;
    try {
      answer = await this.forwardFetch(target, { method, headers, redirect: "manual" });
    } catch (error) {
      throw new HttpError(502, "upstream", `the request to ${target.hostname} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (answer.status >= 300 && answer.status < 400 && answer.headers.has("location")) {
      // The client follows the redirect itself, with no Sand credential. Only to the feed host or its content hosts.
      let location: URL | null = null;
      try {
        location = new URL(answer.headers.get("location")!, target);
      } catch {
        location = null;
      }
      if (!location || location.protocol !== "https:" || !feedRedirectAllowed(feed.entry, location.hostname)) {
        await answer.body?.cancel().catch(() => {});
        await this.feedAudit(caller, entry, name, "feed.refused", { reason: "redirect", host: location?.hostname ?? null, ...via });
        return feedRefusal(502, [`sand: The feed "${name}" sent a redirect to a host that Sand does not permit for it (${location?.hostname ?? "no valid address"}).`, FEED_GO_AROUND]);
      }
    }
    if (answer.status === 401 || answer.status === 403) {
      await answer.body?.cancel().catch(() => {});
      await this.feedAudit(caller, entry, name, "feed.credential_failed", { status: answer.status, credential: feed.credential, ...via });
      return feedRefusal(403, credentialFailedLines(name, feed.credential));
    }
    const out = forwardResponseHeaders(answer.headers);
    for (const drop of ["www-authenticate", "set-cookie"]) out.delete(drop);
    return new Response(method === "HEAD" ? null : answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
  }

  /** The credential of a feed for a request of the sandbox, or the `sand:` lines of a refusal. Never logged. */
  private async feedCredential(entry: SandboxEntry, feed: EffectiveFeed): Promise<{ token: string; username?: string } | { status: number; lines: string[] }> {
    const name = feed.entry.name;
    const source = feed.entry.credential;
    // An agent credential only on the cloud backend (ADR 0006); effectiveFeeds chose it so, and this checks it again.
    const agent = feed.credential.owner === "agent" && this.isCloud(entry) ? source?.agent : undefined;
    const secret = feed.credential.owner === "shared" ? source?.shared : agent && "secret" in agent ? agent : undefined;
    const identity = agent && "managedIdentity" in agent ? agent.managedIdentity : undefined;
    if ((secret || identity) && this.feedTokens) {
      try {
        if (identity) return { token: await this.feedTokens.managedIdentity(identity) };
        return { token: await this.feedTokens.secret(secret!.secret), ...(secret!.username ? { username: secret!.username } : {}) };
      } catch (error) {
        // The message names the source, never a value.
        console.error(`feed "${name}": ${error instanceof FeedTokenError ? error.message : "the credential failed"}`);
        return { status: 502, lines: [`sand: The control plane could not get the credential of the feed "${name}". An operator can see why in its log.`, FEED_GO_AROUND] };
      }
    }
    if (feed.credential.owner === "person" && feed.credential.source === "azure-devops") {
      const host = this.adoHost();
      const login = host ? ((await this.gitLogin(entry.userId, host)) as { access?: unknown } | null) : null;
      if (typeof login?.access === "string" && login.access) return { token: login.access };
      return {
        status: 403,
        lines: [
          `sand: The owner of this sandbox has no valid Azure DevOps login, so the feed "${name}" gets no credential.`,
          "sand: The owner can run \"sand login azure-devops\" outside the sandbox.",
          FEED_GO_AROUND,
        ],
      };
    }
    return { status: 403, lines: [`sand: The control plane does not serve the credential of the feed "${name}".`, FEED_GO_AROUND] };
  }

  /** A feed refusal in the audit: at most one row an hour for each sandbox, feed and action (section 4.1). */
  private async feedAudit(caller: Caller, entry: SandboxEntry, feed: string, action: "feed.refused" | "feed.credential_failed", detail: Record<string, unknown>, method = ""): Promise<void> {
    // A refused method has its own row (an hour for each method), so that a publish try is seen. The Docker host has
    // its own rows.
    const key = `${entry.userId}/${entry.sandboxId} ${feed} ${action} ${method} ${typeof detail.from === "string" ? detail.from : ""}`;
    const now = this.now().getTime();
    const last = this.feedAudits.get(key);
    if (last !== undefined && now - last < FEED_AUDIT_EVERY_MS) return;
    if (this.feedAudits.size >= 10_000) this.feedAudits.clear();
    this.feedAudits.set(key, now);
    await this.audit(caller, action, { sandboxId: entry.sandboxId, owner: entry.userId, ...(entry.identity ? { identity: entry.identity } : {}), feed, ...detail });
  }

  /**
   * The caller of a feed request of a Docker host (docs/package-feeds.md, "The Docker host"). The feed rules of the
   * Docker host hold a ticket that the service sealed: the owner, the agent sandbox and the Docker host. It holds while
   * that Docker host is the current one of the sandbox, the sandbox has the credentials outside on the cloud backend,
   * and the token of the rules of the sandbox is valid (a revoke of the sandbox stops its Docker host too). The ticket
   * is no sandbox token: it serves no other path.
   */
  private async dockerHostFeedCaller(request: Request): Promise<{ caller: Extract<Caller, { kind: "sandbox" }>; entry: SandboxEntry }> {
    const header = request.headers.get("authorization") ?? "";
    const ticket = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    let facts: { u?: unknown; s?: unknown; r?: unknown; x?: unknown };
    try {
      facts = JSON.parse(await this.sealer.open(ticket, DOCKER_HOST_TICKET)) as typeof facts;
    } catch {
      throw new HttpError(401, "unauthenticated", "the ticket of the Docker host is not valid");
    }
    const refused = () => new HttpError(403, "forbidden", "only the current Docker host of a sandbox with the credentials outside can use this path");
    if (typeof facts.u !== "string" || typeof facts.s !== "string" || typeof facts.r !== "string") throw refused();
    // The end time (since 0.32.0). A ticket of 0.31 has none: it holds until the next change of the rules of its Docker
    // host, which this version makes at the first use of the Docker host after the upgrade (`dockerHostReady`).
    if (facts.x !== undefined && (typeof facts.x !== "number" || facts.x <= this.now().getTime())) throw refused();
    const entry = await this.store.getSandbox(facts.u, facts.s);
    if (!entry || entry.cloud?.dockerHost?.ref !== facts.r || this.proxyMode(entry) !== "cloud" || !entry.rules) throw refused();
    const token = await this.store.getSandboxToken(entry.rules.hash);
    const user = token && !token.revokedAt ? await this.store.getUser(entry.userId) : null;
    if (!token || !user) throw refused();
    await this.requireAllowedUser(user.id);
    return { caller: { kind: "sandbox", user, token }, entry };
  }

  /**
   * The service relay (docs/service-callers.md, "Relay"): `/relay/<service>/<path>`. A sandbox with the credentials
   * outside that a service made calls that service through sand. Sand sends the call to the relay address of the
   * service with a token of its own identity and the facts of the call; the sandbox and its egress policy hold no
   * credential of the service. Every refusal is the same 403 and names no service.
   */
  private async relayRequest(request: Request, url: URL, parts: string[]): Promise<Response> {
    const refused = () => new HttpError(403, "forbidden", "this sandbox cannot use the relay path");
    const method = request.method.toUpperCase();
    // A service token is refused in `authenticate` (no `services` option); a person gets the 403 below.
    const caller = await this.authenticate(request);
    if (caller.kind !== "sandbox") throw refused();
    const sandboxId = caller.token.sandboxId;
    const entry = await this.store.getSandbox(caller.user.id, sandboxId);
    // Only the egress proxy has the token of a sandbox with the credentials outside (as on the forward path).
    if (!entry || !this.proxyMode(entry)) throw refused();
    if (!this.sessionStore) throw new UnavailableError("the session store is not ready");
    const chatId = await this.sessionStore.chatSessionOnSandbox(caller.user.id, sandboxId);
    const session = chatId ? await this.sessionStore.getSession(caller.user.id, chatId) : null;
    const gateway = this.gateways.get(parts[1] ?? "");
    if (gateway) return this.mcpGatewayRequest(request, url, caller, entry, session, gateway);
    // A platform relay: every sandbox with the credentials outside, with or without a chat session, no grant.
    const platform = this.platformRelays().find((item) => item.name === parts[1]);
    let service: ServiceApp;
    if (platform) {
      service = platform;
    } else {
      const via = entry.via ?? null;
      const own = via ? this.services.get(via.toLowerCase()) : undefined;
      if (!via || !own?.relay || parts[1] !== own.name) throw refused();
      // The service may still act for the person (a bridge does not know the mode; neither does the relay). A host that
      // acts for the person (R-7): the grant of the origin of the session.
      if (!(await this.serviceAllowed(caller.user.id, via, null, viaOrigin(session?.viaChain)))) throw refused();
      if (!session || (session.via ?? "").toLowerCase() !== own.appId) throw refused();
      service = own;
    }
    const relay = service.relay!;
    if (!RELAY_METHODS.includes(method)) throw new HttpError(405, "method_not_allowed", "the relay sends only GET, POST and DELETE");

    const rest = url.pathname.slice(`/relay/${service.name}`.length);
    const target = relayTarget(relay.url, rest, url.search);
    if (!target) throw new HttpError(400, "invalid", "the relay path is not valid");
    let body: ArrayBuffer | undefined;
    if (method === "POST") {
      const tooLarge = () => new HttpError(413, "too_large", "the request body is larger than 1 MiB");
      if (Number(request.headers.get("content-length") ?? 0) > RELAY_BODY_LIMIT) throw tooLarge();
      body = await request.arrayBuffer();
      if (body.byteLength > RELAY_BODY_LIMIT) throw tooLarge();
    }
    // R-15: the policy of the session refuses some MCP tool calls here (docs/git.md, "The policy of a session").
    const { policy, refused: refusedCall } = await this.relayPolicy(caller, entry, service.name, body, request.headers.get("content-encoding"));
    if (refusedCall) return refusedCall;
    if (!this.relayTokens) throw new HttpError(503, "unavailable", "the relay has no identity of this control plane");
    let token: string;
    try {
      token = await this.relayTokens.token(relayScope(relay.audience));
    } catch (error) {
      // The error has no token; it can name the audience, thus it stays in the log of the control plane.
      console.error("sand: the relay could not get a token:", error instanceof Error ? error.message : String(error));
      throw new HttpError(502, "upstream", "the relay could not get a token");
    }
    const headers = relayRequestHeaders(request.headers, token, {
      userId: await this.relayUser(entry.userId, session?.id ?? null),
      sandboxId,
      sessionId: session?.id ?? null,
      labels: session?.labels ?? {},
      requestId: crypto.randomUUID(),
      principal: principalOf(entry),
      policy,
      profile: session?.switchboardProfile ?? null,
    });
    // No body and no query in the audit: they can hold the data of the person.
    const audit = (status: number) =>
      this.audit(caller, "relay.call", { sandboxId, service: service.name, method, path: rest || "/", status });
    let answer: Response;
    try {
      answer = await this.relayFetch(target, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      await audit(timeout ? 504 : 502);
      throw timeout
        ? new HttpError(504, "timeout", "the relayed call took longer than 60 seconds")
        : new HttpError(502, "upstream", "the relayed call failed");
    }
    await audit(answer.status);
    return new Response(this.observedBody(caller, sandboxId, session, service.name, body, policy, answer), {
      status: answer.status,
      statusText: answer.statusText,
      headers: relayResponseHeaders(answer.headers),
    });
  }

  /**
   * The pull requests of a session (docs/git.md, "The pull requests of a session"): when the body of a relayed call has
   * a `tools/call` that creates or updates a pull request, the answer passes through a reader that records each pull
   * request that the answer of the Git host names (src/control/pull-requests.ts), for the chat session of the sandbox.
   * Else the body of the answer, unchanged. A new pull request gets the audit record `pull_request.opened`.
   */
  private observedBody(
    caller: Caller,
    sandboxId: string,
    session: Session | null,
    name: string,
    body: ArrayBuffer | undefined,
    policy: SessionPolicy | null,
    answer: Response,
  ): ReadableStream<Uint8Array> | null {
    const sessions = this.sessionApi;
    if (!answer.body || !session || !sessions || answer.status < 200 || answer.status > 299) return answer.body;
    const calls = pullRequestCalls(body);
    if (calls.size === 0) return answer.body;
    // An Azure DevOps answer that names its repository with no organization: the one repository of the session with that name.
    const candidates = [...(policy?.repositories ?? []), ...session.repos, ...session.usedRepos];
    return observeAnswer(answer.body, answer.headers.get("content-type"), calls, async (call, result) => {
      const found = pullRequestOfResult(call, result, candidates);
      if (!found) return;
      const outcome = await sessions.pullRequestSeen(session.id, sandboxId, call.kind, found);
      if (outcome === "opened") {
        await this.audit(caller, "pull_request.opened", {
          sandboxId, sessionId: session.id, service: name, tool: call.tool, host: found.host, repository: found.repository, number: found.number,
        });
      }
    });
  }

  /**
   * Enforcement settings from the control plane's persisted sandbox MCP selection, never from the relayed URL query.
   * Multiple entries for one gateway contribute the union of their tool patterns when any entry enables enforcement.
   */
  private gatewayToolPatterns(entry: SandboxEntry, gatewayName: string): string[] | undefined {
    const servers = entry.cloud?.spec?.mcp?.servers;
    if (!servers) return undefined;
    let enforce = false;
    const patterns = new Set<string>();
    for (const configured of Object.values(servers)) {
      if (!("gateway" in configured) || configured.gateway !== gatewayName) continue;
      if (configured.enforce === true) enforce = true;
      for (const pattern of configured.tools ?? []) patterns.add(pattern);
    }
    return enforce ? [...patterns] : undefined;
  }

  /**
   * R-15: the policy of the sandbox for a relayed call, and the answer to a `tools/call` that the policy refuses (an
   * MCP tool error, with the reason as a `sand:` line). Each refused tool gets an audit row `mcp.refused`.
   */
  private async relayPolicy(
    caller: Caller,
    entry: SandboxEntry,
    name: string,
    body: ArrayBuffer | undefined,
    encoding: string | null,
    allowedTools?: readonly string[],
  ): Promise<{ policy: SessionPolicy | null; refused: Response | null }> {
    const policy = this.sessionStore ? await this.sessionStore.sandboxPolicy(entry.userId, entry.sandboxId) : null;
    // A compressed body cannot be read here, thus it cannot pass the check: refuse it.
    if ((policy || allowedTools !== undefined) && body && encoding && encoding.trim().toLowerCase() !== "identity") {
      throw new HttpError(415, "invalid", "sand: this sandbox's relay policy requires a body with no content-encoding");
    }
    const refusal = body && (policy || allowedTools !== undefined) ? mcpRefusal(policy, body, allowedTools) : null;
    if (!refusal) return { policy, refused: null };
    for (const item of refusal.refused) {
      await this.audit(caller, "mcp.refused", { sandboxId: entry.sandboxId, service: name, tool: item.tool, reason: "session_policy" });
    }
    return { policy, refused: refusal.answer === null ? new Response(null, { status: 202 }) : Response.json(refusal.answer) };
  }

  /**
   * The person for `x-sand-user`: the owner, a person. For an agent owner (docs/agent-host.md, section 5): the object
   * ID of the actor of the running prompt when it is a person; else null, and the header is not sent.
   */
  private async relayUser(ownerId: string, sessionId: string | null): Promise<string | null> {
    if (!isAgentOwner(ownerId)) return ownerId;
    const actor = sessionId && this.sessionStore ? await this.sessionStore.turnActor(sessionId) : null;
    return actor?.startsWith("user:") ? actor.slice("user:".length) : null;
  }

  /**
   * A call of an MCP gateway (docs/mcp.md): `/relay/<gateway>/<path>`. Every sandbox with the credentials outside can
   * reach every gateway; the gateway decides what the owner may do. Sand adds the credential of the gateway here.
   */
  private async mcpGatewayRequest(
    request: Request,
    url: URL,
    caller: Caller & { kind: "sandbox" },
    entry: SandboxEntry,
    session: Session | null,
    gateway: McpGateway,
  ): Promise<Response> {
    const method = request.method.toUpperCase();
    if (!RELAY_METHODS.includes(method)) throw new HttpError(405, "method_not_allowed", "the relay sends only GET, POST and DELETE");
    const rest = url.pathname.slice(`/relay/${gateway.name}`.length);
    const target = relayTarget(gateway.url, rest, url.search);
    if (!target) throw new HttpError(400, "invalid", "the relay path is not valid");
    const body = method === "POST" ? await relayBody(request) : undefined;
    const { policy, refused } = await this.relayPolicy(
      caller, entry, gateway.name, body, request.headers.get("content-encoding"), this.gatewayToolPatterns(entry, gateway.name),
    );
    if (refused) return refused;
    const headers = relayBaseHeaders(request.headers);
    const auth = gateway.auth;
    if (auth.kind === "entra") {
      if (!this.relayTokens) throw new HttpError(503, "unavailable", "the relay has no identity of this control plane");
      try {
        headers.set("authorization", `Bearer ${await this.relayTokens.token(relayScope(auth.audience))}`);
      } catch (error) {
        console.error("sand: the gateway relay could not get a token:", error instanceof Error ? error.message : String(error));
        throw new HttpError(502, "upstream", "the relay could not get a token");
      }
    } else if (auth.kind === "sharedKey") {
      headers.set(auth.header, `${auth.prefix ?? ""}${this.gatewayKeys[gateway.name]!}`);
    } else {
      const stored = await this.store.getCredential(entry.userId, gatewayKeyProvider(gateway.name));
      if (!stored) {
        throw new HttpError(401, "unauthorized", `no key for the gateway "${gateway.name}"; run: sand gateway login ${gateway.name}`);
      }
      const key = await this.sealer.open(stored.sealed, gatewayKeyContext(entry.userId, gateway.name));
      headers.set(auth.header, `${auth.prefix ?? ""}${key}`);
    }
    if (sendsIdentityHeaders(gateway)) {
      setRelayFacts(headers, {
        userId: await this.relayUser(entry.userId, session?.id ?? null),
        sandboxId: entry.sandboxId,
        sessionId: session?.id ?? null,
        labels: session?.labels ?? {},
        requestId: crypto.randomUUID(),
        principal: principalOf(entry),
        policy,
        profile: session?.switchboardProfile ?? null,
      });
      if (entry.identity && gateway.tokenResources?.length) await this.addAgentTokens(headers, caller, entry, gateway);
    }
    const answer = await this.relayForward(caller, entry.sandboxId, gateway.name, method, rest, target, headers, body);
    return new Response(this.observedBody(caller, entry.sandboxId, session, gateway.name, body, policy, answer), {
      status: answer.status,
      statusText: answer.statusText,
      headers: answer.headers,
    });
  }

  /**
   * The tokens of the agent identity of the sandbox for the `entra` upstreams of a gateway: one
   * `x-switchboard-upstream-token: <resource>=<token>` for each resource of `tokenResources` (the switchboard
   * repository, docs/mcp-credentials.md 2.1). Entra has no on-behalf-of exchange for an app token, so the holder of the
   * identity sends it. The same checks as the token endpoint of the sandbox. A token that sand cannot get is left out
   * with a message: the gateway then refuses only the tools of that resource.
   */
  private async addAgentTokens(headers: Headers, caller: Caller & { kind: "sandbox" }, entry: SandboxEntry, gateway: McpGateway): Promise<void> {
    if (!this.agents) return;
    let identity: AgentIdentity;
    try {
      identity = this.usableIdentity(caller.user, entry.identity!, entry.via ?? null);
    } catch (error) {
      console.error(`sand: the gateway "${gateway.name}" gets no agent token:`, error instanceof Error ? error.message : String(error));
      return;
    }
    if (!identity.local && !this.isCloud(entry)) return;
    for (const resource of gateway.tokenResources ?? []) {
      try {
        const token = await this.agentToken(caller, identity, resource, `gateway:${gateway.name}`);
        headers.append(UPSTREAM_TOKEN_HEADER, `${resource}=${token.accessToken}`);
      } catch (error) {
        console.error(`sand: no token of the identity "${identity.name}" for ${resource} (gateway "${gateway.name}"):`, error instanceof Error ? error.message : String(error));
      }
    }
  }

  /** Send a relayed call, with the audit `relay.call` (no body, query or header). */
  private async relayForward(
    caller: Caller,
    sandboxId: string,
    name: string,
    method: string,
    rest: string,
    target: URL,
    headers: Headers,
    body: ArrayBuffer | undefined,
  ): Promise<Response> {
    const audit = (status: number) => this.audit(caller, "relay.call", { sandboxId, service: name, method, path: rest || "/", status });
    let answer: Response;
    try {
      answer = await this.relayFetch(target, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      await audit(timeout ? 504 : 502);
      throw timeout
        ? new HttpError(504, "timeout", "the relayed call took longer than 60 seconds")
        : new HttpError(502, "upstream", "the relayed call failed");
    }
    await audit(answer.status);
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: relayResponseHeaders(answer.headers) });
  }

  /** The identity with this name, if the settings permit it to the engineer. The check runs at the bind and at each token request. */
  private usableIdentity(user: User, name: string, via?: string | null): AgentIdentity {
    const identity = this.agents?.settings.identities.find((item) => item.name === name);
    if (!identity) throw new HttpError(403, "forbidden", `this control plane has no agent identity "${name}"`);
    // An agent owner uses only its own identity, while its host lists it; never `canUse` (docs/agent-host.md, section 6).
    if (isAgentOwner(user.id)) {
      if (user.id !== `${AGENT_OWNER_PREFIX}${name}` || !this.ownerHost(user.id, via)) {
        throw new HttpError(403, "forbidden", `the identity "${name}" is not hosted for this owner`);
      }
      return identity;
    }
    // An identity in the list of an agent host is not for a person (docs/agent-host.md, section 9).
    if (this.hostOf(name)) {
      throw new HttpError(403, "identity_hosted", `the identity "${name}" is owned by an agent host (Agent Plane); a person cannot use it`);
    }
    if (!canUse(identity, user)) throw new HttpError(403, "forbidden", `you do not have the permission to use the identity "${name}"`);
    return identity;
  }

  /** True: the sandbox runs on the cloud backend of the control plane. */
  private isCloud(entry: Pick<SandboxEntry, "backend" | "cloud">): boolean {
    return this.cloud !== undefined && entry.cloud !== null && entry.backend === this.cloud.kind;
  }

  /**
   * The value of "identity" in a request for a sandbox record. Not given: the old value stays.
   * A sandbox gets its identity when its record starts, and then the identity is fixed:
   * a sandbox that changes its permissions while it runs is not safe. `fixed` is true for a record that exists.
   */
  private boundIdentity(user: User, value: unknown, old: string | null, cloud: boolean, fixed: boolean): string | null {
    if (value === undefined) return old;
    if (fixed && value !== old) {
      throw new HttpError(409, "conflict", "the identity of a sandbox cannot change; make a new sandbox with the other identity");
    }
    if (value === null) return null;
    if (typeof value !== "string") throw new HttpError(400, "invalid", '"identity" must be the name of an agent identity, or null');
    const identity = this.usableIdentity(user, value);
    if (!identity.local && !cloud) {
      throw new HttpError(403, "forbidden", `only a cloud sandbox of the control plane can use the identity "${identity.name}"`);
    }
    return identity.name;
  }

  /**
   * A Git request of a sandbox (clone, fetch or push). The sandbox token stops
   * here: the request goes to the Git host with the login of the engineer.
   */
  /**
   * A request of the Git proxy. Each request gets an ID (header x-sand-request-id). A request that fails after the
   * caller is known writes one audit record `git.failed` with the ID, the stage and the reason (docs/git.md, "Failed
   * Git requests"), and the message to Git names the ID.
   */
  private async gitRequest(request: Request, url: URL): Promise<Response> {
    const trace: GitTrace = { requestId: `git_${crypto.randomUUID().replaceAll("-", "")}`, stage: "route" };
    let answer: Response;
    try {
      answer = await this.gitProxy(request, url, trace);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      answer = await this.gitFailure(request, trace, error);
    }
    answer.headers.set(GIT_REQUEST_ID_HEADER, trace.requestId);
    return answer;
  }

  /**
   * The records `git.failed`, the newest first. Filters: request (the request ID), sandbox (the sandbox ID), since (an
   * ISO time), limit (1 to 500, default 50). userId null: the records of all users (admin).
   */
  private async gitFailures(url: URL, userId: string | null): Promise<Record<string, unknown>[]> {
    const detail: Record<string, string> = {};
    const requestId = url.searchParams.get("request");
    if (requestId) detail.requestId = requestId;
    const sandboxId = url.searchParams.get("sandbox");
    if (sandboxId) detail.sandboxId = sandboxId;
    if (userId) detail.userId = userId;
    const since = url.searchParams.get("since");
    if (since !== null && Number.isNaN(Date.parse(since))) throw new HttpError(400, "invalid", "since must be an ISO time");
    const limit = Number(url.searchParams.get("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new HttpError(400, "invalid", "limit must be an integer from 1 to 500");
    const rows: AuditEntry[] = await this.store.findAudit({
      action: "git.failed", detail, ...(since !== null ? { since: new Date(since).toISOString() } : {}), limit,
    });
    return rows.map((row) => ({ at: row.at, actor: row.actor, ...row.detail, ...(row.via ? { via: row.via } : {}) }));
  }

  /** Record a failed Git request (`git.failed`) and make the answer for Git. A 401 (no or bad sandbox token) has no record. */
  private async gitFailure(request: Request, trace: GitTrace, error: HttpError): Promise<Response> {
    const caller = trace.caller;
    const recorded = caller !== undefined && error.status !== 401;
    if (recorded) {
      try {
        await this.audit(caller, "git.failed", gitFailureDetail(caller, trace, error));
      } catch (failure) {
        console.error(`control plane: no audit record for the failed Git request ${trace.requestId}: ${failure instanceof Error ? failure.message : failure}`);
      }
    }
    const message = recorded ? `${error.message} (sand request ${trace.requestId})` : error.message;
    // A push that Git can read gets the report of receive-pack: Git then shows the message ("remote: sand: ...") and
    // "[remote rejected]". To other errors of a POST Git shows only "RPC failed; HTTP <status>".
    if (trace.operation === "git-receive-pack" && trace.commands) {
      const { updates, capabilities } = trace.commands;
      const report = refusedPush(updates, updates, capabilities, message, `sand request ${trace.requestId}`, `sand request ${trace.requestId}`);
      if (report) return new Response(report, { status: 200, headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
    }
    // Git shows a text answer of info/refs ("remote: ..."); other clients get the JSON error.
    if ((request.headers.get("user-agent") ?? "").startsWith("git/")) {
      return new Response(`${message}\n`, {
        status: error.status,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-sand-code": error.code },
      });
    }
    return json({ error: { code: error.code, message, ...(recorded ? { requestId: trace.requestId } : {}) } }, error.status);
  }

  private async gitProxy(request: Request, url: URL, trace: GitTrace): Promise<Response> {
    const parsed = parseGitPath(url.pathname, url.searchParams);
    const host = parsed && this.gitHosts.get(parsed.host);
    // The repository path at the Git host (Azure DevOps: the forms of the URL, and the list of organizations).
    const upstreamPath = parsed && host && (host.upstreamPath ? host.upstreamPath(parsed.repository) : parsed.repository);
    if (!parsed || !host || !upstreamPath) throw new HttpError(404, "not_found", "no such Git host, repository or Git operation");
    const git: GitRequest = { ...parsed, repository: upstreamPath };
    Object.assign(trace, { host: host.host, repository: git.repository, operation: git.operation, write: git.write, stage: "auth" });
    if (request.method !== (git.operation === "info/refs" ? "GET" : "POST")) {
      throw new HttpError(405, "invalid", "the method is not correct for this Git operation");
    }
    let caller: Caller;
    try {
      caller = await this.authenticate(request, { basic: true });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 401) throw error;
      // Git asks its credential helper only after this answer.
      return new Response(`${error.message}\n`, { status: 401, headers: { "www-authenticate": 'Basic realm="sand"' } });
    }
    trace.caller = caller;
    trace.stage = "policy";
    // R-15: the policy of the session of the sandbox (docs/git.md, "The policy of a session"), before any other check:
    // it only narrows, and a refusal never reaches the Git host.
    const sessionPolicy = caller.kind === "sandbox" && this.sessionStore ? await this.sessionStore.sandboxPolicy(caller.user.id, caller.token.sandboxId) : null;
    const policyRefusal = sessionPolicy ? gitRefusal(sessionPolicy, git.write) : null;
    if (policyRefusal && caller.kind === "sandbox") {
      const access = git.write ? "write" : "read";
      const key = gitReadKey(host.host, git.repository) ?? `${host.host}/?`;
      if (this.gitRefusals.shouldRecord(`${caller.user.id}/${caller.token.sandboxId}`, key, access)) {
        await this.audit(caller, "git.refused", {
          host: host.host, repository: key, access, reason: "session_policy", policy: sessionPolicy!.git, sandboxId: caller.token.sandboxId, requestId: trace.requestId,
        });
      }
      return new Response(`${policyRefusal.lines.join("\n")}\n`, {
        status: 403,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-sand-code": "not_allowed" },
      });
    }
    // An agent identity with a Git policy for the host uses the installation token of the App. All other callers use the login of the engineer.
    const policy = await this.gitPolicy(caller, host, git);
    // The repository list of the deployment, then the repositories of the session policy (S7), then the approvals,
    // before a credential is added (docs/repository-approvals.md, sections 5 and 6; docs/git.md, "The policy of a
    // session"). A refusal never reaches the Git host, thus it never makes a read record (R13).
    const access = git.write ? "write" : "read";
    const listKey = gitReadKey(host.host, git.repository);
    const repositories = sessionPolicy?.repositories ?? null;
    const outcome = this.gitList || repositories
      ? await proxyDecision({
          list: this.gitList,
          key: listKey,
          access,
          agentOwner: isAgentOwner(caller.user.id),
          sandbox: caller.kind === "sandbox" && !isAgentOwner(caller.user.id) ? { userId: caller.user.id, sandboxId: caller.token.sandboxId } : null,
          approvals: this.gitList ? await this.gitApprovals() : null,
          actor: this.actorOf(caller),
          repositories,
        })
      : ({ allow: true, grant: null } as const);
    if (!outcome.allow) {
      const key = listKey ?? `${host.host}/?`;
      const owner = caller.kind === "sandbox" ? `${caller.user.id}/${caller.token.sandboxId}` : caller.user.id;
      if (outcome.refusedRecord && this.gitRefusals.shouldRecord(owner, key, access)) {
        // S7: the session whose policy refused the repository, or whose run policy left no person to approve it.
        const sessionId = (outcome.reason === "not_in_run_policy" || outcome.reason === "not_in_deployment_list") && caller.kind === "sandbox"
          ? await this.sessionStore?.policySession(caller.user.id, caller.token.sandboxId)
          : null;
        await this.audit(caller, "git.refused", {
          host: host.host, repository: key, access, reason: outcome.reason,
          credential: policy ? policy.app.kind ?? "installation" : "login",
          ...(caller.kind === "sandbox" ? { sandboxId: caller.token.sandboxId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(outcome.request ? { request: outcome.request } : {}),
          requestId: trace.requestId,
        });
      }
      return outcomeResponse(outcome);
    }
    const viaGrant = outcome.grant ? { grant: outcome.grant } : {};
    let authorization: string;
    trace.stage = "credential";
    trace.credential = policy ? policy.app.kind ?? "installation" : "login";
    if (policy) {
      try {
        authorization = await policy.app.authorization(policy.identity.name, policy.repository, policy.policy);
      } catch (error) {
        if (!(error instanceof GitAppError)) throw error;
        throw new HttpError(error.status, error.status === 403 ? "refused" : "upstream", `no Git access for the identity "${policy.identity.name}": ${error.message}`);
      }
    } else {
      // An agent owner has only the Git policy of its identity: never a login (docs/agent-host.md, section 3).
      if (isAgentOwner(caller.user.id)) {
        throw new HttpError(403, "forbidden", `the identity of this sandbox has no Git policy for ${host.host}`);
      }
      let credential = await this.store.getCredential(caller.user.id, host.name);
      trace.refresh = credential ? "not_due" : "no_login";
      if (credential && this.isDue(credential)) {
        trace.refresh = await this.refreshOne(caller.user.id, host.name);
        credential = await this.store.getCredential(caller.user.id, host.name);
      }
      if (!credential || credential.status !== "ok") {
        throw new HttpError(403, "needs_login", `no login for ${host.host}; run "sand login ${host.name}" on your computer`);
      }
      const login = JSON.parse(await this.sealer.open(credential.sealed, `${caller.user.id}/${host.name}`)) as unknown;
      // When the access token of the login ends (seconds from now; below 0: it ended). Only the time, never the token.
      const expires = (login as { expires?: unknown } | null)?.expires;
      if (typeof expires === "number") trace.loginExpiresIn = Math.round((expires - this.now().getTime()) / 1000);
      authorization = host.authorization(login);
    }

    const headers = new Headers({ authorization });
    for (const name of GIT_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    let data: ArrayBuffer | undefined;
    if (request.method === "POST") {
      trace.stage = "body";
      if (Number(request.headers.get("content-length") ?? 0) > MAX_GIT_BODY) throw tooLarge();
      // Read the body before the hand-over (see gatewayRequest).
      data = await request.arrayBuffer();
      if (data.byteLength > MAX_GIT_BODY) throw tooLarge();
    }
    // The probe of Git before a large push (a flush packet only) changes no ref: it goes to the Git host as it is.
    const probe = git.operation === "git-receive-pack" && data !== undefined && isPushProbe(new Uint8Array(data));
    if (git.write && git.operation !== "info/refs" && data && !probe) {
      trace.stage = "guard";
      const prefix = sessionPolicy?.git === "push-branch" ? sessionPolicy.branchPrefix ?? null : null;
      const refusal = await this.guardPush(caller, host, git, authorization, request.headers.get("content-encoding"), data, prefix, trace);
      if (refusal) return refusal;
    }
    if (git.write && git.operation !== "info/refs" && !probe) {
      await this.audit(caller, "git.push", {
        host: host.host,
        repository: git.repository,
        ...(policy ? { credential: policy.app.kind ?? "installation", identity: policy.identity.name, app: policy.appName } : {}),
        ...viaGrant,
        requestId: trace.requestId,
      });
    }
    trace.stage = "upstream";
    let answer: Response;
    try {
      answer = await fetch(`${host.upstream}/${git.repository}/${git.operation}${url.search}`, {
        method: request.method,
        headers,
        body: data,
        redirect: "manual",
        signal: request.signal,
      });
    } catch (error) {
      throw new HttpError(502, "upstream", `no answer from ${host.host}: ${error instanceof Error ? error.message : error}`);
    }
    // A challenge of the Git host must not go to the sandbox: Git would then send the sandbox token again and again.
    if (answer.status === 401 || answer.status === 403) {
      trace.upstream = upstreamFacts(answer.status, answer.headers);
      await answer.body?.cancel();
      // A refused installation token goes out of the memory. The next request gets a new token; this request does not try again.
      if (policy && answer.status === 401) await policy.app.refused(authorization);
      const login = policy
        ? `the ${policy.app.kind === "managed-identity" ? "managed identity token" : "installation token"} of the identity "${policy.identity.name}"`
        : "the login of the engineer";
      const code = trace.upstream.code ? `, ${trace.upstream.code}` : "";
      throw new HttpError(403, "refused", `${host.host} refused ${login} for ${git.repository} (HTTP ${answer.status}${code})`);
    }
    // Another error of the Git host goes to Git as it is, with a record.
    if (answer.status >= 400) {
      trace.upstream = upstreamFacts(answer.status, answer.headers);
      try {
        await this.audit(caller, "git.failed", gitFailureDetail(caller, trace, new HttpError(answer.status, "upstream", "")));
      } catch (failure) {
        console.error(`control plane: no audit record for the failed Git request ${trace.requestId}: ${failure instanceof Error ? failure.message : failure}`);
      }
    }
    // A fetch of objects that worked (R13): the sandbox used the repository. Not `info/refs` alone (ls-remote), and
    // not an error: only `git-upload-pack` with 200.
    if (answer.status === 200 && git.operation === "git-upload-pack" && caller.kind === "sandbox") {
      await this.recordGitRead(caller, host, git.repository, {
        ...(policy ? { credential: policy.app.kind ?? "installation", identity: policy.identity.name } : { credential: "login" }),
        ...viaGrant,
      });
    }
    const out = new Headers();
    for (const name of ["content-type", "cache-control"]) {
      const value = answer.headers.get(name);
      if (value) out.set(name, value);
    }
    return new Response(answer.body, { status: answer.status, headers: out });
  }

  /**
   * Record a read of the Git proxy (R13, docs/repositories-design.md, section 4): the key of the repository on the
   * sandbox (sandbox_git_reads), and its open sessions get it as "used". Not a grant. The first read of a key by a
   * sandbox writes one audit record `git.fetch` (rule 8), not each request. Keys only: never the URL. A failure here
   * must not fail the clone, thus it is only logged.
   */
  private async recordGitRead(
    caller: Extract<Caller, { kind: "sandbox" }>,
    host: GitHost,
    repository: string,
    credential: { credential: string; identity?: string; grant?: string },
  ): Promise<void> {
    const key = gitReadKey(host.host, repository);
    if (!key || !this.sessions) return;
    try {
      if (await this.sessions.gitRead(caller.user.id, caller.token.sandboxId, host.host, key)) {
        await this.audit(caller, "git.fetch", { host: host.host, repository: key, sandboxId: caller.token.sandboxId, ...credential });
      }
    } catch (error) {
      console.error(`the Git read was not recorded: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  /**
   * The Git policy of the agent identity of the sandbox for this host, after its checks. Null: the
   * caller is not a sandbox, or its identity has no Git policy for the host; then the login of the
   * engineer applies, as before. The checks run before any request to the Git host.
   */
  private async gitPolicy(
    caller: Caller,
    host: GitHost,
    git: GitRequest,
  ): Promise<{ identity: AgentIdentity; policy: GitPolicy; repository: string; app: GitAppCredential; appName: string } | null> {
    if (caller.kind !== "sandbox" || !this.agents) return null;
    const entry = await this.store.getSandbox(caller.user.id, caller.token.sandboxId);
    const named = entry?.identity ? this.agents.settings.identities.find((item) => item.name === entry.identity) : undefined;
    const policies = named?.git?.[host.host];
    if (!policies) return null;
    // The same checks as for an Azure token of the identity.
    const { identity } = await this.sandboxIdentity(caller);
    // A repository is in one policy at most (the file check). That policy gives the App and the access.
    const policy = findPolicy(policies, git.repository, host.host);
    const repository = policy && policyRepository(policy, git.repository, host.host);
    if (!policy || !repository) {
      throw new HttpError(403, "forbidden", `the Git policy of the identity "${identity.name}" does not permit ${git.repository}`);
    }
    if (git.write && policy.access !== "write") {
      throw new HttpError(403, "forbidden", `the Git policy of the identity "${identity.name}" permits only clone and fetch`);
    }
    // Never the login of the engineer for an identity with a policy: that login can have more access.
    // A policy with "app" uses only that App, never the default App: the two Apps have different installations and permissions.
    const app = policy.app ? (Object.hasOwn(host.apps ?? {}, policy.app) ? host.apps![policy.app] : undefined) : host.app;
    if (!app) {
      if (host.host === AZURE_DEVOPS_HOST) {
        const name = policy.app ? `the managed identity "${policy.app}"` : "a managed identity (SAND_AZURE_DEVOPS_GIT_CLIENT_ID)";
        throw new HttpError(403, "forbidden", `the control plane has no ${name} for ${host.host}`);
      }
      const name = policy.app ? `the GitHub App "${policy.app}"` : "a GitHub App";
      throw new HttpError(403, "forbidden", `the control plane has no key for ${name} for ${host.host}`);
    }
    return { identity, policy, repository, app, appName: policy.app ?? DEFAULT_GIT_APP };
  }

  /** Refresh each login that is due. The service calls this on a timer. Return the count. */
  async refreshDue(limit = 50): Promise<number> {
    const due = await this.store.dueCredentials(this.now().toISOString(), limit);
    let refreshed = 0;
    for (const credential of due) {
      if (!(await this.isAllowedUser(credential.userId))) continue;
      await this.refreshOne(credential.userId, credential.provider);
      refreshed += 1;
    }
    return refreshed;
  }

  /** The refresh operations that are in progress, thus one login never has two refresh calls at the same time. */
  private readonly refreshes = new Map<string, Promise<RefreshOutcome>>();

  /** Refresh one login if it is due. This is safe to call from the timer and from a request at the same time. */
  private refreshOne(userId: string, providerName: string): Promise<RefreshOutcome> {
    const context = `${userId}/${providerName}`;
    let running = this.refreshes.get(context);
    if (!running) {
      running = this.refreshNow(userId, providerName).finally(() => this.refreshes.delete(context));
      this.refreshes.set(context, running);
    }
    return running;
  }

  private async refreshNow(userId: string, providerName: string): Promise<RefreshOutcome> {
    if (!(await this.isAllowedUser(userId))) return "skipped";
    const provider = this.adapters.get(providerName);
    // Read the row again: a different caller can have done the refresh a moment ago.
    const credential = await this.store.getCredential(userId, providerName);
    if (!provider || !credential || !this.isDue(credential)) return "skipped";
    const context = `${userId}/${providerName}`;
    const updatedAt = this.now().toISOString();
    try {
      const login = JSON.parse(await this.sealer.open(credential.sealed, context)) as unknown;
      const result = await provider.refresh(login);
      await this.store.putCredential({
        ...credential,
        sealed: await this.sealer.seal(JSON.stringify(result.login), context),
        refreshAt: result.refreshAt?.toISOString() ?? null,
        lastError: null,
        updatedAt,
      });
      return "refreshed";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const expired = error instanceof LoginExpired;
      await this.store.putCredential({
        ...credential,
        status: expired ? "needs_login" : "ok",
        refreshAt: expired ? null : new Date(this.now().getTime() + RETRY_MS).toISOString(),
        lastError: message,
        updatedAt,
      });
      if (expired) {
        await this.store.audit({
          at: updatedAt,
          actor: "service:refresh",
          action: "login.expired",
          detail: { userId, provider: providerName },
        });
      }
      return expired ? "expired" : "failed";
    }
  }

  private isDue(credential: { status: string; refreshAt: string | null }): boolean {
    return credential.status === "ok" && credential.refreshAt !== null && credential.refreshAt <= this.now().toISOString();
  }

  /**
   * With `basic`, the token can also be the password of HTTP Basic. Git sends it that way.
   * With `services`, the caller can be a service (docs/service-callers.md); else a service token gets 403.
   */
  private authenticate(request: Request, options?: { basic?: boolean; services?: boolean }): Promise<Caller>;
  private authenticate(request: Request, options: { basic?: boolean; services?: boolean; serviceEvents: true }): Promise<Caller | ServiceFeedCaller>;
  private async authenticate(request: Request, options: { basic?: boolean; services?: boolean; serviceEvents?: boolean } = {}): Promise<Caller | ServiceFeedCaller> {
    const basic = options.basic === true;
    const header = request.headers.get("authorization") ?? "";
    let token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token && basic && header.startsWith("Basic ")) {
      const pair = Buffer.from(header.slice(6).trim(), "base64").toString();
      token = pair.slice(pair.indexOf(":") + 1);
    }
    if (!token) throw new HttpError(401, "unauthenticated", "send a bearer token");
    if (token === OUTSIDE_TOKEN) throw outsideError();

    if (token.startsWith(TOKEN_PREFIX)) return this.sandboxCaller(token);
    if (token.startsWith(COMPUTER_TOKEN_PREFIX)) return this.computerCaller(token, request);
    if (token.startsWith(EGRESS_TICKET_PREFIX)) return this.egressCaller(token, request);
    let verified: VerifiedToken;
    try {
      verified = this.verifier.verifyToken
        ? await this.verifier.verifyToken(token)
        : { kind: "user", user: await this.verifier.verify(token), clientId: null };
    } catch (error) {
      if (!(error instanceof IdentityError)) throw error;
      throw new HttpError(401, "unauthenticated", error.message);
    }
    const service = verified.clientId ? this.services.get(verified.clientId) : undefined;
    if (verified.kind === "app") return this.appCaller(request, verified, service, options.services === true, options.serviceEvents === true);
    const user = verified.user;
    // SAND_PERSON_CLIENTS: only the listed apps (and the allowed services) may ask for a token of a person.
    if (!service && this.personClients && !(verified.clientId && this.personClients.has(verified.clientId))) {
      throw new HttpError(403, "forbidden", "the app that asked for this token is not a client of this control plane");
    }
    await this.requireAllowedUser(user.id);
    await this.store.upsertUser(user);
    // A delegated token of a client that is not a service: a person, as before (docs/service-callers.md).
    if (!service) return { kind: "user", user };
    const path = new URL(request.url).pathname;
    const refuse = (message: string) => this.serviceRefused(service.appId, user.id, path, message);
    if (!service.modes.includes("delegated")) throw await refuse(`the service "${service.name}" may not call with a delegated token`);
    if (!options.services) throw await refuse("a service cannot use this path");
    const named = request.headers.get(ON_BEHALF_OF_HEADER);
    if (named !== null && named.trim().toLowerCase() !== user.id.toLowerCase()) {
      throw await refuse(`the header ${ON_BEHALF_OF_HEADER} names a different person than the token`);
    }
    return { kind: "service", user, service, mode: "delegated", expiresAt: verified.expiresAt ?? null };
  }

  /**
   * A refused call of a known service: an audit row (docs/service-callers.md), then the 403 (`code`: `forbidden`, or
   * `grant_required` for a grant of the origin that does not hold, R-7). The actor is the person only when sand
   * verified the person (a delegated token, or a call that passed the checks); else the app, with the person that the
   * header claimed in the detail.
   */
  private async serviceRefused(
    appId: string,
    userId: string | null,
    path: string,
    message: string,
    claimed: string | null = null,
    extra: Record<string, unknown> = {},
    code = "forbidden",
  ): Promise<HttpError> {
    await this.store.audit({
      at: this.now().toISOString(),
      actor: userId ? (isAgentOwner(userId) ? userId : `user:${userId}`) : `app:${appId}`,
      action: "service.refused",
      detail: { path, reason: message, ...(claimed ? { onBehalfOf: claimed } : {}), ...(code !== "forbidden" ? { code } : {}), ...extra },
      via: appId,
    }).catch((error) => console.error("the audit of a refused service call failed", error));
    return new HttpError(403, code, message);
  }

  /**
   * Whether a service may still act for a person: allowed, the person admitted, and for an app-only call (`app`
   * true) a grant that holds. `app` null: either mode (a bridge, that does not know how the service called).
   * An agent host with the mode `app` (R-7, docs/agent-host.md section 15): the grant of the person to `origin` (the
   * first service of the chain of the session) holds; with no origin, the grant to the host itself.
   */
  private async serviceAllowed(userId: string, via: string, app: boolean | null, origin: string | null = null): Promise<boolean> {
    const service = this.services.get(via.toLowerCase());
    // An agent owner: only its host, while the host lists the identity (docs/agent-host.md). No grant.
    if (isAgentOwner(userId)) return this.ownerHost(userId, via) !== null;
    if (service?.agentHost) {
      if (!service.modes.includes("app") || !(await this.isAllowedUser(userId))) return false;
      return (await this.grantProblem(userId, origin ?? service.appId)) === null;
    }
    if (!service || !(await this.isAllowedUser(userId))) return false;
    const delegated = service.modes.includes("delegated");
    if (app === false || (app === null && delegated)) return delegated;
    if (!service.modes.includes("app")) return false;
    return (await this.grantProblem(userId, service.appId)) === null;
  }

  /**
   * Why the grant of a person to a service does not hold now, or null: it holds. The service must be in
   * `SAND_SERVICES` with the mode `app` (else `forbidden`); the grant must exist, not be revoked, and not have ended
   * (else `grant_required`).
   */
  private async grantProblem(userId: string, appId: string): Promise<{ code: string; message: string } | null> {
    const service = this.services.get(appId.toLowerCase());
    if (!service || !service.modes.includes("app")) {
      return { code: "forbidden", message: `the service ${appId} is not an allowed service with the mode "app" of this control plane; a person cannot grant it` };
    }
    const grant = await this.store.getServiceGrant(userId.toLowerCase(), service.appId);
    // A revoked grant stays revoked, also when the app leaves the list and comes back; only a new grant opens it.
    if (!grant || grant.revokedAt !== null) {
      return { code: "grant_required", message: `the person did not let the service "${service.name}" act for them; the person grants it in Sand (sand services grant ${service.name})` };
    }
    if (this.grantEnd(grant.createdAt) <= this.now().toISOString()) {
      return { code: "grant_required", message: `the grant of the person for the service "${service.name}" expired; the person must grant it again` };
    }
    return null;
  }

  /** The end of the grant of a person, from its time of grant. */
  private grantEnd(createdAt: string): string {
    return new Date(new Date(createdAt).getTime() + this.grantMs).toISOString();
  }

  /**
   * An app-only token (no person in it). Only an allowed service with mode `app`, the role, the person in the header,
   * and a grant of that person that holds. The person must be admitted and known (signed in once).
   */
  private async appCaller(
    request: Request,
    verified: Extract<VerifiedToken, { kind: "app" }>,
    service: ServiceApp | undefined,
    allowed: boolean,
    serviceEvents: boolean,
  ): Promise<ServiceCaller | ServiceFeedCaller> {
    if (service?.agentHost) return this.hostCaller(request, verified, service, allowed, serviceEvents);
    if (!service || !service.modes.includes("app")) {
      throw new HttpError(403, "forbidden", "this app is not an allowed service of this control plane");
    }
    const named = (request.headers.get(ON_BEHALF_OF_HEADER) ?? "").trim().toLowerCase();
    const objectId = OBJECT_ID_PATTERN.test(named) ? named : null;
    const path = new URL(request.url).pathname;
    // The person in the header is only a claim until the checks pass: the actor is the app.
    const refuse = (message: string) => this.serviceRefused(service.appId, null, path, message, objectId ?? (named || null));
    if (!verified.roles.includes(SERVICE_ROLE)) throw await refuse(`the token of the service does not have the app role "${SERVICE_ROLE}"`);
    if (!allowed) throw await refuse("a service cannot use this path");
    if (serviceEvents && request.method === "GET" && path === "/v1/events") {
      return { kind: "service-feed", service, expiresAt: verified.expiresAt ?? null };
    }
    if (!objectId) throw await refuse(`an app-only call must name the person (an object ID) in the header ${ON_BEHALF_OF_HEADER}`);
    const grant = await this.store.getServiceGrant(objectId, service.appId);
    // A revoked grant stays revoked, also when the app leaves the list and comes back; only a new grant opens it.
    if (!grant || grant.revokedAt !== null) throw await refuse(`the person did not let the service "${service.name}" act for them`);
    if (this.grantEnd(grant.createdAt) <= this.now().toISOString()) {
      throw await refuse(`the grant of the person for the service "${service.name}" expired; the person must grant it again`);
    }
    if (!(await this.isAllowedUser(objectId))) throw await refuse("this user is not admitted to this control plane");
    const user = await this.store.getUser(objectId);
    if (!user) throw await refuse("the person has not signed in to this control plane");
    return { kind: "service", user, service, mode: "app", expiresAt: verified.expiresAt ?? null };
  }

  /**
   * An app-only token of an agent host (docs/agent-host.md). The role `Sand.AgentHost`, and one of:
   * - the owner `agent:<identity>` in `x-sand-owner`, an identity in the list of this host (the agent path; no grant);
   * - a person in `x-sand-on-behalf-of`, when the host also has the mode `app` (R-7, section 15): `carrierCaller`.
   * The actor is only recorded: the host authorized it. `x-via` is taken from a host only, and recorded.
   */
  private async hostCaller(
    request: Request,
    verified: Extract<VerifiedToken, { kind: "app" }>,
    service: ServiceApp,
    allowed: boolean,
    serviceEvents: boolean,
  ): Promise<ServiceCaller | ServiceFeedCaller> {
    const path = new URL(request.url).pathname;
    const owner = (request.headers.get(OWNER_HEADER) ?? "").trim();
    const refuse = (message: string) => this.serviceRefused(service.appId, null, path, message, null, owner ? { owner: owner.slice(0, 200) } : {});
    if (!verified.roles.includes(AGENT_HOST_ROLE)) throw await refuse(`the token of the agent host does not have the app role "${AGENT_HOST_ROLE}"`);
    if (!allowed) throw await refuse("an agent host cannot use this path");
    if (serviceEvents && request.method === "GET" && path === "/v1/events") {
      return { kind: "service-feed", service, expiresAt: verified.expiresAt ?? null };
    }
    if (request.headers.has(ON_BEHALF_OF_HEADER)) {
      if (!service.modes.includes("app")) {
        throw await refuse(`the agent host "${service.name}" may not act for a person: its SAND_SERVICES entry does not have the mode "app"`);
      }
      return this.carrierCaller(request, verified, service, path, owner);
    }
    if (!owner) throw await refuse(`an agent host call must name the owner in the header ${OWNER_HEADER}: agent:<identity>, or the person in ${ON_BEHALF_OF_HEADER}`);
    if (!owner.startsWith(AGENT_OWNER_PREFIX)) {
      throw await refuse(`the owner in ${OWNER_HEADER} must be an agent identity (agent:<identity>); for a person, send ${ON_BEHALF_OF_HEADER}`);
    }
    const identity = owner.slice(AGENT_OWNER_PREFIX.length);
    if (this.hostOf(identity)?.appId !== service.appId) throw await refuse(`the agent host "${service.name}" may not own the identity "${identity}"`);
    const { actor, actorName } = hostActor(request);
    const chain = hostChain(request, service);
    const user: User = { id: owner, tenant: this.agents?.tenantId ?? "", login: owner };
    await this.store.upsertUser(user);
    return {
      kind: "service", user, service, mode: "agent-host", expiresAt: verified.expiresAt ?? null,
      host: { identity, actor, actorName },
      ...(chain ? { chain } : {}),
    };
  }

  /**
   * R-7 (docs/agent-host.md, section 15): an agent host with the mode `app` acts for the person in
   * `x-sand-on-behalf-of`. The owner is the person: admitted and signed in once. The first service of `x-via` is the
   * origin, and the grant of the person to it must hold (`grant_required`); with no `x-via` the host is the origin
   * and needs the grant itself. The chain is `x-via` and then the host.
   */
  private async carrierCaller(
    request: Request,
    verified: Extract<VerifiedToken, { kind: "app" }>,
    service: ServiceApp,
    path: string,
    owner: string,
  ): Promise<ServiceCaller> {
    const named = (request.headers.get(ON_BEHALF_OF_HEADER) ?? "").trim().toLowerCase();
    const objectId = OBJECT_ID_PATTERN.test(named) ? named : null;
    const refuse = (message: string, extra: Record<string, unknown> = {}, code = "forbidden") =>
      this.serviceRefused(service.appId, null, path, message, objectId ?? (named.slice(0, 200) || null), extra, code);
    if (!objectId) throw await refuse(`an agent host that acts for a person must name the person (an object ID) in the header ${ON_BEHALF_OF_HEADER}`);
    if (owner && owner.toLowerCase() !== `user:${objectId}`) {
      throw await refuse(`send the owner in one header: ${OWNER_HEADER} (agent:<identity>) or ${ON_BEHALF_OF_HEADER} (a person), not both`, { owner: owner.slice(0, 200) });
    }
    const { actor, actorName } = hostActor(request);
    const chain = hostChain(request, service) ?? [`${SERVICE_PRINCIPAL_PREFIX}${service.appId}`];
    const origin = viaOrigin(chain)!;
    const problem = await this.grantProblem(objectId, origin);
    if (problem) throw await refuse(problem.message, { via: chain.join(",") }, problem.code);
    if (!(await this.isAllowedUser(objectId))) throw await refuse("this user is not admitted to this control plane");
    const user = await this.store.getUser(objectId);
    if (!user) throw await refuse("the person has not signed in to this control plane");
    return {
      kind: "service", user, service, mode: "app", expiresAt: verified.expiresAt ?? null, chain,
      carrier: { origin, actor: actor ?? `user:${objectId}`, actorName },
    };
  }

  /**
   * The agent host that may own this identity now, or null (docs/agent-host.md). The identity must be in
   * SAND_IDENTITIES and in the list of a host. Each check reads the settings: a removed identity stops at once.
   */
  private hostOf(identity: string): ServiceApp | null {
    if (!this.agents?.settings.identities.some((item) => item.name === identity)) return null;
    for (const service of this.services.values()) {
      const names = service.agentHost?.identities;
      if (names && (names.includes("*") || names.includes(identity))) return service;
    }
    return null;
  }

  /** The agent host of an agent owner (`agent:<identity>`) that is also the `via` of the record, or null. */
  private ownerHost(userId: string, via: string | null | undefined): ServiceApp | null {
    if (!isAgentOwner(userId)) return null;
    const host = this.hostOf(userId.slice(AGENT_OWNER_PREFIX.length));
    return host && (via === undefined || host.appId === (via ?? "").toLowerCase()) ? host : null;
  }

  /**
   * The paths of a service (docs/service-callers.md). An explicit list: every other path is 403. A service sees and
   * changes only the sandboxes and sessions that it made, and gets no token, terminal, exec or file access.
   */
  private async serviceRequest(request: Request, url: URL, parts: string[], caller: ServiceCaller, origin: string): Promise<Response> {
    try {
      return await this.servicePaths(request, url, parts, caller, origin);
    } catch (error) {
      // Each refused call of a service is in the audit (docs/service-callers.md).
      const status = error instanceof HttpError || error instanceof SessionApiError ? error.status : 0;
      if (status === 403) await this.serviceRefused(caller.service.appId, caller.user.id, url.pathname, (error as Error).message);
      throw error;
    }
  }

  private async servicePaths(request: Request, url: URL, parts: string[], caller: ServiceCaller, origin: string): Promise<Response> {
    const method = request.method;
    const [, area, id, action] = parts;
    const appId = caller.service.appId;
    const forbidden = () => new HttpError(403, "forbidden", "a service cannot use this path");
    // An agent host names the actor of each change (docs/agent-host.md, section 5).
    if (caller.host && method !== "GET" && !caller.host.actor) {
      throw new HttpError(400, "invalid", `a change of an agent host needs the header ${ACTOR_HEADER}: "user:<object ID>" or "agent:<id>"`);
    }

    if (area === "repositories" && id === "check" && !action && parts.length === 3 && method === "GET") {
      return json(await this.checkRepository(caller.user, url.searchParams.get("repo")));
    }
    if (area === "repositories" && !id && !action && parts.length === 2 && method === "GET") {
      return json(await this.repositories(caller.user));
    }
    if (area === "me" && !id && method === "GET") {
      return json({
        user: caller.user,
        admin: false,
        sandboxId: null,
        service: { appId, name: caller.service.name, mode: caller.mode },
      });
    }
    if (area === "models" && !id && method === "GET") {
      const harness = url.searchParams.get("harness") || "omp";
      const list = await this.modelList(caller.user.id, harness);
      return json(list ?? { harness, models: [], providers: [], default: null });
    }
    // The usage of the sessions of this service only (rows with its `via`). Read only.
    if (area === "usage" && !id && method === "GET") return this.usageRead(url, caller.user.id, appId);
    if (area === "sandboxes" && !id && method === "GET") {
      const keep = sandboxFilter(url);
      const own = (await this.store.listSandboxes(caller.user.id)).filter((entry) => entry.via === appId && keep(entry));
      return json({
        sandboxes: (await this.withStates(own)).map((entry) => this.view(entry)),
        terminals: false,
        cloud: this.cloud ? { backend: this.cloud.kind, image: this.cloudImage, location: this.cloudLocation } : null,
      });
    }
    if (area === "sandboxes" && !id && method === "POST") {
      return json({ sandbox: this.view(await this.createSandbox(caller, origin, await body(request))) }, 201);
    }
    if (area === "sandboxes" && id && parts.length <= 4) {
      const known = !action && method === "GET" || !action && method === "DELETE" || !action && method === "PATCH" ||
        (action === "start" || action === "stop") && method === "POST";
      if (!known) throw forbidden();
      const entry = await this.store.getSandbox(caller.user.id, id);
      if (!entry || entry.via !== appId) throw new HttpError(404, "not_found", "no such sandbox");
      if (!action && method === "GET") {
        this.states = undefined;
        return json({ sandbox: this.view((await this.withStates([entry]))[0]!) });
      }
      if (action === "start" || action === "stop") {
        const input = await body(request).catch(() => ({}) as Record<string, unknown>);
        return json({ sandbox: this.view(await this.changeState(caller, caller.user, id, action, input.prepare === true ? origin : null)) });
      }
      if (method === "PATCH") return json({ sandbox: await this.patchSandbox(caller, caller.user, id, await body(request)) });
      return json({ revoked: await this.deleteSandbox(caller, caller.user, id) });
    }
    if (area === "sessions" && this.sessions) {
      const facts = caller.host ?? caller.carrier;
      const user = {
        ...caller.user, via: appId, until: caller.expiresAt, app: caller.mode === "app",
        ...(facts ? { host: { actor: facts.actor, actorName: facts.actorName } } : {}),
        ...(caller.chain ? { chain: caller.chain } : {}),
        ...(caller.carrier ? { origin: caller.carrier.origin } : {}),
      };
      const answer = await this.sessions.client(request, url, parts, user, this.sandboxHost(caller, caller.user, origin));
      if (!answer) throw forbidden();
      // Each change of a service through the session paths is in the audit, next to the person.
      if (method !== "GET" && answer.ok) await this.audit(caller, "service.session", { method, path: url.pathname, status: answer.status });
      return answer;
    }
    throw forbidden();
  }

  /**
   * `GET /v1/usage`: the model tokens of one person, from the start of a UTC day. Owner scoped; for a service
   * (`via`), only the rows of its own sandboxes and sessions.
   *
   * - `days` (1 to 366, default 7).
   * - `session=<id>` (repeatable) and `label=k=v` (repeatable, AND): only the rows of those sessions.
   * - `groupBy=session` or `groupBy=label:<key>`: the sums of each session, or of each value of a label key.
   *   A row with no session, or a session with no such label, has the group key null.
   * Without `groupBy` the answer is `{since, usage}` with the rows of a day, a sandbox, a provider and a model.
   * Sand sums tokens and cost at the list price. It makes no projection and no budget.
   */
  private async usageRead(url: URL, userId: string, via?: string): Promise<Response> {
    const days = Math.min(Math.max(Math.trunc(Number(url.searchParams.get("days") ?? 7)) || 7, 1), 366);
    // From the start of the UTC day, thus the first day of the answer is complete.
    const since = new Date(this.now().getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
    const sessionParams = url.searchParams.getAll("session");
    const labelParams = url.searchParams.getAll("label");
    const groupBy = url.searchParams.get("groupBy");
    if (sessionParams.length === 0 && labelParams.length === 0 && groupBy === null) {
      return json({ since, usage: await this.store.sumUsage(userId, since, { via }) });
    }
    let labelKey: string | null = null;
    if (groupBy !== null && groupBy !== "session") {
      labelKey = groupBy.startsWith("label:") ? groupBy.slice("label:".length) : null;
      if (labelKey === null || labelProblem(labelKey, "")) throw new HttpError(400, "invalid", 'groupBy must be "session" or "label:<key>"');
    }
    let labels: Record<string, string> = {};
    try {
      labels = parseLabelFilter(labelParams);
    } catch (error) {
      throw new HttpError(400, "invalid", error instanceof Error ? error.message : String(error));
    }
    const sessions = this.sessionStore;
    if (!sessions && (labelParams.length > 0 || labelKey !== null)) throw new HttpError(501, "not_implemented", "this control plane has no sessions");
    // The labels live in the session store, the usage rows in this store: join them here, not in SQL.
    let wanted: Set<string> | null = sessionParams.length > 0 ? new Set(sessionParams) : null;
    if (labelParams.length > 0) {
      const matching = await sessions!.sessionIdsWithLabels(userId, labels, via);
      wanted = wanted ? new Set([...wanted].filter((id) => matching.has(id))) : matching;
    }
    const rows = (await this.store.sumUsage(userId, since, { via, bySession: true })).filter(
      (row) => wanted === null || (row.sessionId != null && wanted.has(row.sessionId)),
    );
    if (groupBy === null) {
      // The rows of a day, a sandbox, a provider and a model, as with no filter: merge the sessions.
      const merged = new Map<string, UsageSum>();
      for (const { sessionId: _session, ...row } of rows) {
        const key = JSON.stringify([row.day, row.sandboxId, row.provider, row.model]);
        const into = merged.get(key);
        if (into) addSum(into, row);
        else merged.set(key, { ...row });
      }
      return json({ since, usage: [...merged.values()] });
    }
    const values = labelKey === null ? null : await sessions!.labelValues(userId, labelKey, via);
    const groups = new Map<string | null, { key: string | null; sessions: Set<string>; requests: number; input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number }>();
    for (const row of rows) {
      const key = values === null ? (row.sessionId ?? null) : row.sessionId ? (values.get(row.sessionId) ?? null) : null;
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { key, sessions: new Set(), requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }));
      if (row.sessionId) group.sessions.add(row.sessionId);
      addSum(group, row);
    }
    const out = [...groups.values()]
      .sort((a, b) => b.costUsd - a.costUsd || String(a.key).localeCompare(String(b.key)))
      .map(({ sessions: set, ...group }) => ({ ...group, sessions: set.size }));
    return json({ since, groupBy, groups: out });
  }

  /** The grants of a person for the services (`/v1/services`). Only the person, never a service or a sandbox. */
  private async grantRequest(request: Request, caller: Caller, id: string | undefined, action: string | undefined, length: number): Promise<Response> {
    const user = this.userOnly(caller);
    const userId = user.id.toLowerCase();
    const method = request.method;
    const grantView = (grant: { appId: string; createdAt: string; revokedAt: string | null }) =>
      ({ appId: grant.appId, createdAt: grant.createdAt, expiresAt: this.grantEnd(grant.createdAt), revokedAt: grant.revokedAt });
    if (!id && method === "GET") {
      const grants = new Map((await this.store.listServiceGrants(userId)).map((grant) => [grant.appId, grant]));
      // A grant of an app that is no longer allowed stays in the list (unlisted), thus the person can revoke it.
      const unlisted = [...grants.values()].filter((grant) => !this.services.has(grant.appId));
      return json({
        // An agent host is listed only with the mode `app` (R-7): a person grants it when it is itself the origin.
        services: [...this.services.values()].filter((service) => !service.agentHost || service.modes.includes("app")).map((service) => {
          const grant = grants.get(service.appId);
          // The relay settings (an address and an audience) stay in the control plane.
          return { appId: service.appId, name: service.name, modes: service.modes, grant: grant ? grantView(grant) : null };
        }),
        unlisted: unlisted.map((grant) => ({ appId: grant.appId, grant: grantView(grant) })),
      } satisfies ServiceList);
    }
    if (id && action === "grant" && length === 4 && (method === "PUT" || method === "DELETE")) {
      const appId = id.toLowerCase();
      const listed = this.services.get(appId);
      if (!listed && method === "DELETE" && (await this.store.getServiceGrant(userId, appId))) {
        const revoked = await this.store.revokeServiceGrant(userId, appId, this.now().toISOString());
        await this.sessions?.closeService(user.id, appId);
        await this.audit(caller, "service.revoke", { appId, unlisted: true, revoked });
        return json({ revoked });
      }
      const service = listed;
      if (!service) throw new HttpError(404, "not_found", "no such service");
      if (method === "PUT") {
        if (!service.modes.includes("app")) {
          throw new HttpError(409, "conflict", `the service "${service.name}" does not call with an app-only token; it needs no grant`);
        }
        const grant = await this.store.putServiceGrant(userId, service.appId, this.now().toISOString());
        await this.audit(caller, "service.grant", { appId: service.appId, name: service.name });
        return json({ grant: grantView(grant) });
      }
      const revoked = await this.store.revokeServiceGrant(userId, service.appId, this.now().toISOString());
      // The open streams of the service for the person end now, not at the end of the token; so do the bridge streams
      // of its sessions.
      await this.sessions?.closeService(user.id, service.appId);
      await this.audit(caller, "service.revoke", { appId: service.appId, name: service.name, revoked });
      return json({ revoked });
    }
    throw new HttpError(404, "not_found", "no such path");
  }

  private async sandboxCaller(token: string): Promise<Extract<Caller, { kind: "sandbox" }>> {
    if (token === OUTSIDE_TOKEN) throw outsideError();
    const record = token.startsWith(TOKEN_PREFIX) ? await this.store.getSandboxToken(await hashToken(token)) : null;
    const user = record && !record.revokedAt ? await this.store.getUser(record.userId) : null;
    if (!record || !user) throw new HttpError(401, "unauthenticated", "the sandbox token is not valid");
    await this.requireAllowedUser(user.id);
    return { kind: "sandbox", user, token: record };
  }

  /**
   * The caller of a computer token (docs/host-agent.md, section 4.3): the person of the computer, only on the paths of
   * the agent, and only for the sandboxes of that computer. A revoked computer gets 401: the agent then stops.
   */
  private async computerCaller(token: string, request: Request): Promise<Extract<Caller, { kind: "user" }>> {
    const computer = await this.store.computerByToken(await hashToken(token));
    // The agent deletes its files only for the code computer_revoked; a 401 with a different code (or of a proxy) does
    // not stop it (docs/host-agent.md, section 4.5).
    if (computer?.revokedAt) throw new HttpError(401, COMPUTER_REVOKED, "this computer is revoked");
    const user = computer ? await this.store.getUser(computer.userId) : null;
    if (!computer || !user) throw new HttpError(401, COMPUTER_UNKNOWN, "the control plane knows no computer with this token; run \"sand host enable\" on the computer again");
    await this.requireAllowedUser(user.id);
    const parts = new URL(request.url).pathname.split("/").filter(Boolean);
    if (!(await this.computerMay(computer, request.method, parts))) {
      throw new HttpError(403, "forbidden", "the token of a computer cannot use this path");
    }
    return { kind: "user", user, computer };
  }

  /** The paths of a computer token (docs/host-agent.md, section 4.3). */
  private async computerMay(computer: ComputerRecord, method: string, parts: string[]): Promise<boolean> {
    const [root, area, id, action, ...more] = parts;
    if (root !== "v1" || more.length > 0) return false;
    if (area === "computers" && id === "self") return (method === "POST" && action === "hello") || (method === "DELETE" && action === undefined);
    if ((area === "link" || area === "logins") && id === undefined && method === "GET") return true;
    // The clone of `create` (repositories): where the Git proxy clones a repository, as for `sand new --repo`.
    if (area === "repositories" && id === "check" && action === undefined && method === "GET") return true;
    if (area !== "sandboxes" || !id) return false;
    const allowed = (action === undefined && (method === "GET" || method === "PUT")) ||
      (action === "token" && method === "POST") || (action === "feeds" && method === "GET");
    // Only a sandbox of this computer that has a record: after a delete, the token gets no new sandbox token.
    return allowed && (await this.store.computerOfSandbox(computer.userId, id)) === computer.id && (await this.store.getSandbox(computer.userId, id)) !== null;
  }

  /** `/v1/computers` (docs/host-agent.md, section 4): the registration, the list, the revoke and the heartbeat. */
  private async computersRequest(request: Request, caller: Caller, id: string | undefined, action: string | undefined, method: string, length: number): Promise<Response> {
    const self = caller.kind === "user" ? caller.computer : undefined;
    if (self) {
      if (id === "self" && action === "hello" && method === "POST" && length === 4) {
        const input = await body(request).catch(() => ({}) as Record<string, unknown>);
        const version = typeof input.version === "string" && /^[0-9A-Za-z.+-]{1,40}$/.test(input.version) ? input.version : self.version;
        const platform = COMPUTER_PLATFORMS.find((value) => value === input.platform) ?? self.platform;
        await this.store.touchComputer(self.id, this.now().toISOString(), version, platform);
        return json({ computer: { id: self.id, name: self.name }, controlEndpoint: this.hostDialer?.endpoint ?? null });
      }
      if (id === "self" && action === undefined && method === "DELETE" && length === 3) {
        await this.revokeComputer(caller, self, "computer");
        return json({ revoked: true });
      }
      throw new HttpError(403, "forbidden", "the token of a computer cannot use this path");
    }
    const user = this.userOnly(caller);
    if (id === "challenge" && action === undefined && method === "POST" && length === 3) {
      if (!this.hostDialer) throw new HttpError(501, "not_implemented", "this control plane has no link key (SAND_LINK_KEY), thus no computers");
      const expires = this.now().getTime() + CHALLENGE_MS;
      const plain = JSON.stringify({ u: user.id, n: randomBytes(16).toString("hex"), e: expires });
      return json({ challenge: await this.sealer.seal(plain, "computer-challenge"), expiresAt: new Date(expires).toISOString() });
    }
    if (id === undefined && method === "GET" && length === 2) {
      const list = await this.store.listComputers(user.id);
      return json({ available: this.hostDialer !== undefined, computers: await Promise.all(list.map((computer) => this.computerView(computer))) });
    }
    if (id === undefined && method === "POST" && length === 2) return this.registerComputer(caller, user, await body(request));
    if (id && id !== "self" && action === undefined && length === 3 && (method === "GET" || method === "DELETE")) {
      const computer = await this.store.getComputer(id);
      if (!computer || computer.userId !== user.id) throw new HttpError(404, "not_found", "no such computer");
      if (method === "DELETE") await this.revokeComputer(caller, computer, "person");
      return json({ computer: await this.computerView((await this.store.getComputer(id))!) });
    }
    throw new HttpError(404, "not_found", "no such path");
  }

  /** `POST /v1/computers` (docs/host-agent.md, section 4.4). The token is in this answer only. */
  private async registerComputer(caller: Caller, user: User, input: Record<string, unknown>): Promise<Response> {
    if (!this.hostDialer) throw new HttpError(501, "not_implemented", "this control plane has no link key (SAND_LINK_KEY), thus no computers");
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length < 1 || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) throw new HttpError(400, "invalid", '"name" must be a text of 1 to 64 characters');
    if (typeof input.endpoint !== "string" || !isEndpointId(input.endpoint)) throw new HttpError(400, "invalid", '"endpoint" must be an endpoint ID (64 hexadecimal characters)');
    const platform = COMPUTER_PLATFORMS.find((value) => value === input.platform);
    if (!platform) throw new HttpError(400, "invalid", `"platform" must be one of: ${COMPUTER_PLATFORMS.join(", ")}`);
    if (typeof input.version !== "string" || !/^[0-9A-Za-z.+-]{1,40}$/.test(input.version)) throw new HttpError(400, "invalid", '"version" must be a version text');
    const endpoint = input.endpoint.toLowerCase();
    // The proof of the key (docs/host-agent.md, section 4.4): the agent signs the challenge of this person with the key
    // of the endpoint. Thus nobody can register the endpoint of a computer of a different person.
    await this.checkChallenge(user, input.challenge, input.signature, endpoint);
    const live = await this.store.listComputers(user.id);
    if (live.length >= MAX_COMPUTERS) throw new HttpError(409, "conflict", `you have ${MAX_COMPUTERS} computers; revoke one in Settings first`);
    if (await this.store.liveComputerOfEndpoint(endpoint)) throw new HttpError(409, "conflict", "a computer with this endpoint is registered; revoke it first");
    const token = newComputerToken();
    const computer: ComputerRecord = {
      id: newComputerId(),
      userId: user.id,
      name,
      endpoint,
      tokenHash: await hashToken(token),
      platform,
      version: input.version,
      createdAt: this.now().toISOString(),
      lastSeenAt: null,
      revokedAt: null,
    };
    try {
      await this.store.putComputer(computer);
    } catch (error) {
      // Two registrations of one endpoint at the same time: the unique index of the live endpoints refuses the second.
      if (isUniqueViolation(error)) throw new HttpError(409, "conflict", "a computer with this endpoint is registered; revoke it first");
      throw error;
    }
    await this.audit(caller, "computer.register", { computerId: computer.id, name, platform });
    return json({ computer: this.computerFacts(computer, null), token, controlEndpoint: this.hostDialer.endpoint }, 201);
  }

  /** Check the challenge of `POST /v1/computers/challenge` and the signature of the agent over it. 400 or 403. */
  private async checkChallenge(user: User, challenge: unknown, signature: unknown, endpoint: string): Promise<void> {
    if (typeof challenge !== "string" || challenge.length > 1000 || typeof signature !== "string") {
      throw new HttpError(400, "invalid", '"challenge" and "signature" are necessary: get a challenge with POST /v1/computers/challenge, and sign it with the key of the endpoint ("sand host enable" does this)');
    }
    let facts: { u?: unknown; e?: unknown };
    try {
      facts = JSON.parse(await this.sealer.open(challenge, "computer-challenge"));
    } catch {
      throw new HttpError(400, "invalid", "the challenge is not valid");
    }
    if (facts.u !== user.id) throw new HttpError(403, "forbidden", "the challenge is for a different person");
    if (typeof facts.e !== "number" || facts.e < this.now().getTime()) throw new HttpError(400, "invalid", "the challenge is too old; get a new one");
    if (!verifyRegistration(endpoint, challenge, signature)) throw new HttpError(403, "forbidden", "the signature is not that of the key of the endpoint");
  }

  /**
   * Revoke a computer (docs/host-agent.md, section 4.5). The token is dead at once. The person's revoke also tells an
   * agent that is online, which then stops; an agent that is offline stops at its next heartbeat.
   */
  private async revokeComputer(caller: Caller, computer: ComputerRecord, by: "person" | "computer"): Promise<void> {
    const at = this.now().toISOString();
    if (!(await this.store.revokeComputer(computer.id, at))) return;
    this.computerStatus?.forget(computer.id);
    // The sandbox tokens that the agent got for the sandboxes of the computer stop too (a stolen computer token could
    // have made more of them).
    for (const sandboxId of await this.store.sandboxesOfComputer(computer.id)) await this.store.revokeSandbox(computer.userId, sandboxId, at);
    await this.audit(caller, "computer.revoke", { computerId: computer.id, by });
    if (by === "person") await this.computerCall(caller, computer, "revoked", {}, PING_MS).catch(() => {});
  }

  /** The record of a computer for the API, with its online state (a ping, kept for some seconds). */
  private async computerView(computer: ComputerRecord) {
    const state = computer.revokedAt || !this.computerStatus ? null : await this.computerStatus.of(computer);
    return this.computerFacts(computer, state);
  }

  private computerFacts(computer: ComputerRecord, state: { online: boolean; checkedAt: string; detail?: string; docker?: string } | null) {
    return {
      id: computer.id,
      name: computer.name,
      platform: computer.platform,
      version: computer.version,
      createdAt: computer.createdAt,
      lastSeenAt: computer.lastSeenAt,
      revokedAt: computer.revokedAt,
      online: state?.online ?? false,
      checkedAt: state?.checkedAt ?? null,
      // The agent must have the release of the control plane ("sand update" on the computer, then "sand host enable").
      outdated: !sameRelease(computer.version, VERSION),
      ...(state?.detail ? { detail: state.detail } : {}),
      ...(state?.docker ? { docker: state.docker } : {}),
    };
  }

  /** A computer of the person that is not revoked, for an operation. */
  private async liveComputer(userId: string, computerId: string): Promise<ComputerRecord> {
    if (!this.hostDialer) throw new HttpError(501, "not_implemented", "this control plane has no computers");
    const computer = await this.store.getComputer(computerId);
    if (!computer || computer.userId !== userId) throw new HttpError(404, "not_found", "no such computer");
    if (computer.revokedAt) throw new HttpError(409, "conflict", `the computer "${computer.name}" is revoked`);
    return computer;
  }

  /** One operation on the agent of a computer, with its audit record. A failure is a HostError. */
  private async computerCall<O extends HostOp>(caller: Caller, computer: ComputerRecord, op: O, args: HostArgs<O>, timeoutMs: number): Promise<HostResult<O>> {
    if (!this.hostDialer) throw new HostError("unavailable", "this control plane has no computers");
    const sandboxId = "sandboxId" in args ? (args as { sandboxId: string }).sandboxId : undefined;
    try {
      const result = await this.hostDialer.call(computer, op, args, timeoutMs);
      this.computerStatus?.note(computer.id, { online: true, checkedAt: this.now().toISOString() });
      await this.audit(caller, "computer.op", { computerId: computer.id, op, ...(sandboxId ? { sandboxId } : {}), ok: true });
      return result;
    } catch (error) {
      const failure = error instanceof HostError ? error : new HostError("backend", error instanceof Error ? error.message : String(error));
      if (failure.code === "unavailable") this.computerStatus?.note(computer.id, { online: false, checkedAt: this.now().toISOString(), detail: failure.message });
      await this.audit(caller, "computer.op", { computerId: computer.id, op, ...(sandboxId ? { sandboxId } : {}), ok: false, error: failure.code });
      throw failure;
    }
  }

  /**
   * Make a Docker sandbox on a computer for a new session (docs/host-agent.md, section 7): the record, then `create`.
   * The agent connects the sandbox (its record with the sand-link endpoint, the token and the settings).
   */
  private async computerSandbox(caller: Caller, user: User, input: ComputerSandboxInput): Promise<{ endpoint: string | null }> {
    const computer = await this.liveComputer(user.id, input.computer);
    await this.store.addComputerSandbox(computer.id, user.id, input.sandboxId);
    const now = this.now().toISOString();
    await this.store.putSandbox({
      userId: user.id, sandboxId: input.sandboxId, name: input.name, backend: "docker", location: computer.name, endpoint: null,
      state: "creating", command: null, cloud: null, identity: null, credentialsOutside: false, createdAt: now, updatedAt: now,
      // The labels of the request, as for a new cloud sandbox: the list and the groups of the web app read them here.
      ...(input.labels && Object.keys(input.labels).length > 0 ? { labels: input.labels } : {}),
    });
    this.states = undefined;
    // The selection of the person is the approval of the repositories outside the list of the deployment, as for a
    // sandbox of `sand new --repo` (docs/repository-approvals.md, Q4).
    if (input.repos?.length) await this.selectionGrants(caller, user.id, input.sandboxId, input.repos.map((spec) => spec.repo));
    try {
      await this.computerCall(caller, computer, "create", {
        sandboxId: input.sandboxId,
        name: input.name,
        harness: input.harness,
        ...(input.image ? { image: input.image } : {}),
        ...(input.repos?.length ? { repos: input.repos } : {}),
        ...(input.instructions ? { instructions: input.instructions } : {}),
        ...(input.labels && Object.keys(input.labels).length > 0 ? { labels: input.labels } : {}),
      }, CREATE_MS);
    } catch (error) {
      const entry = await this.store.getSandbox(user.id, input.sandboxId);
      if (entry) await this.store.putSandbox({ ...entry, state: "failed", updatedAt: this.now().toISOString() });
      // The agent removes a sandbox that it could not finish. After a time-out the create can still run there: the
      // delete cancels it (the agent removes the container when the create ends).
      if (error instanceof HostError && (error.code === "unavailable" || error.code === "backend")) {
        await this.computerCall(caller, computer, "delete", { sandboxId: input.sandboxId }, OPERATION_MS).catch(() => {});
      }
      throw new Error(`the computer "${computer.name}" did not make the sandbox: ${error instanceof Error ? error.message : String(error)}`);
    }
    const entry = await this.store.getSandbox(user.id, input.sandboxId);
    return { endpoint: entry?.endpoint ?? null };
  }

  /** Stop a sandbox of a computer. The agent writes the new state into the record. */
  private async stopComputerSandbox(caller: Caller, user: User, sandboxId: string, computerId: string): Promise<void> {
    const computer = await this.liveComputer(user.id, computerId);
    try {
      await this.computerCall(caller, computer, "stop", { sandboxId }, OPERATION_MS);
    } catch (error) {
      throw new HttpError(502, "backend", `the computer "${computer.name}" did not stop the sandbox: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.states = undefined;
  }

  /**
   * Delete a sandbox of a computer on the computer, before the record goes. An offline computer: 502, and the record
   * stays, thus the person can try again. A revoked computer: the sandbox is a local sandbox now, and only the record
   * goes (docs/host-agent.md, section 4.5).
   */
  private async deleteComputerSandbox(caller: Caller, user: User, sandboxId: string): Promise<void> {
    const computerId = await this.store.computerOfSandbox(user.id, sandboxId);
    if (!computerId) return;
    const computer = await this.store.getComputer(computerId);
    if (!computer || computer.revokedAt) return;
    if (!this.hostDialer) throw new HttpError(502, "backend", `this control plane has no link key now, thus it cannot reach the computer "${computer.name}" to delete the sandbox`);
    try {
      await this.computerCall(caller, computer, "delete", { sandboxId }, OPERATION_MS);
    } catch (error) {
      // "not found": the agent has no such sandbox (a create that failed before Docker). Not while the record is
      // "creating": then the create can still run on the computer.
      const entry = await this.store.getSandbox(user.id, sandboxId);
      if (error instanceof HostError && error.code === "not_found" && entry?.state !== "creating") return;
      throw new HttpError(502, "backend", `the computer "${computer.name}" did not delete the sandbox: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.states = undefined;
  }

  /** Start a stopped sandbox of a computer, connect it, and start the bridge of its chat session again. */
  private async startComputerSandbox(caller: Caller, user: User, sandboxId: string, computerId: string): Promise<void> {
    const computer = await this.liveComputer(user.id, computerId);
    const fail = (error: unknown) => new HttpError(502, "backend", `the computer "${computer.name}" did not start the sandbox: ${error instanceof Error ? error.message : String(error)}`);
    try {
      await this.computerCall(caller, computer, "start", { sandboxId }, OPERATION_MS);
      await this.computerCall(caller, computer, "agent", { sandboxId }, OPERATION_MS);
    } catch (error) {
      throw fail(error);
    }
    this.states = undefined;
    const session = this.sessionLink ? await this.sessions?.chatSessionOfSandbox(user.id, sandboxId) : null;
    if (session && this.sessionLink) await this.startBridge(this.sessionLink, user.id, session);
  }

  /**
   * The caller of an egress ticket (src/control/egress-ticket.ts): the sandbox of the record that the ticket stands
   * for, as a sandbox token would be, but only on the paths of the egress rules. Refused: another path, the end time,
   * a different placement or generation, rules that changed since (a new record), a revoke.
   *
   * A ticket of the rules before (`rules.replaced`: a change of the rules on this placement, not a fresh token) is the
   * caller of the current record until its grace ends: the policy can still send it ("The swap"). Then it gets `401
   * egress_ticket_replaced`, which a client may retry. The current record is checked first, so after a revoke (or a
   * fresh token, which keeps no replaced ticket) each ticket gets `401 unauthenticated`.
   */
  private async egressCaller(ticket: string, request: Request): Promise<Extract<Caller, { kind: "sandbox" }>> {
    if (!egressPath(request.method, new URL(request.url).pathname)) {
      throw new HttpError(401, "unauthenticated", "an egress ticket is valid only on the paths of the egress rules");
    }
    const refused = () => new HttpError(401, "unauthenticated", "the egress ticket is not valid");
    const facts = await openEgressTicket(this.sealer, ticket);
    if (!facts) throw refused();
    const now = this.now().getTime();
    if (facts.x <= now) {
      throw new HttpError(401, "unauthenticated", "the egress ticket has ended; the control plane renews it in the rules of the sandbox");
    }
    const entry = await this.store.getSandbox(facts.u, facts.s);
    const rules = entry?.rules;
    if (!entry || !entry.cloud || !rules || this.proxyMode(entry) !== "cloud") throw refused();
    if (entry.cloud.ref !== facts.r || entry.cloud.generation !== facts.g) throw refused();
    if (rules.ref !== facts.r || rules.generation !== facts.g) throw refused();
    const current = rules.shape === facts.h && rules.hash === facts.t;
    // The ticket of a change that runs now: the egress can send it before the change writes the record.
    const pending = !current && rules.pending?.hash === facts.t && rules.pending.shape === facts.h && Date.parse(rules.pending.until) > now;
    const replaced = current || pending ? undefined : rules.replaced?.find((item) => item.hash === facts.t && item.shape === facts.h);
    if (!current && !pending && !replaced) throw refused();
    const record = await this.store.getSandboxToken(pending ? facts.t : rules.hash);
    const fits = record && !record.revokedAt && record.userId === facts.u && record.sandboxId === facts.s;
    const user = fits ? await this.store.getUser(record.userId) : null;
    if (!record || !user) throw refused();
    if (replaced && Date.parse(replaced.until) <= now) {
      throw new HttpError(401, EGRESS_TICKET_REPLACED, "the egress rules of the sandbox changed, and its egress still sent the ticket before them; try again");
    }
    await this.requireAllowedUser(user.id);
    return { kind: "sandbox", user, token: record, egress: true };
  }

  private async isAllowedUser(userId: string): Promise<boolean> {
    // An agent owner is not admitted: its host admits it, while the host lists the identity (docs/agent-host.md).
    if (isAgentOwner(userId)) return this.ownerHost(userId, undefined) !== null;
    const objectId = userId.toLowerCase();
    if (objectId === "*") return false;
    if (this.adminUsers.has(objectId)) return true;
    const entry = await this.store.getAdmission(objectId);
    return entry ? entry.enabled : this.allowedUsers.has(objectId);
  }

  private async requireAllowedUser(userId: string): Promise<void> {
    if (!(await this.isAllowedUser(userId))) throw new HttpError(403, "forbidden", "this user is not admitted to this control plane");
  }

  private requireAdmin(caller: Caller): void {
    const user = this.userOnly(caller);
    if (!this.adminUsers.has(user.id.toLowerCase())) throw new HttpError(403, "forbidden", "only a configured administrator can do this");
  }

  private adminUser(entry: UserAdmission) {
    const admin = this.adminUsers.has(entry.objectId);
    return { ...entry, enabled: admin || entry.enabled, admin, source: "managed" as const };
  }

  private async adminUserList() {
    const entries = new Map((await this.store.listAdmissions()).map((entry) => [entry.objectId, this.adminUser(entry)]));
    const users: {
      objectId: string; email: string; enabled: boolean; admin: boolean;
      source: "configured" | "managed"; updatedAt: string | null;
    }[] = [...entries.values()];
    for (const objectId of new Set([...this.allowedUsers, ...this.adminUsers])) {
      if (entries.has(objectId) || objectId === "*") continue;
      const user = await this.store.getUser(objectId);
      users.push({ objectId, email: user?.login ?? "", enabled: true, admin: this.adminUsers.has(objectId), source: "configured", updatedAt: null });
    }
    return users.sort((a, b) => a.objectId.localeCompare(b.objectId));
  }

  private async putAdminUser(caller: Caller, id: string, input: Record<string, unknown>) {
    this.requireAdmin(caller);
    if (!OBJECT_ID_PATTERN.test(id)) throw new HttpError(400, "invalid", "object ID must be a UUID");
    const objectId = id.toLowerCase();
    const known = this.allowedUsers.has(objectId) || this.adminUsers.has(objectId) ||
      (input.email === "" && await this.store.getAdmission(objectId) !== null);
    if (typeof input.email !== "string" || input.email.length > 254 || /[\x00-\x1f\x7f]/.test(input.email) ||
      !(input.email === "" && known) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) {
      throw new HttpError(400, "invalid", "email must be an email label of at most 254 characters");
    }
    if (typeof input.enabled !== "boolean") throw new HttpError(400, "invalid", "enabled must be a boolean");
    if (this.adminUsers.has(objectId) && !input.enabled) throw new HttpError(403, "forbidden", "configured administrators cannot be disabled");
    const entry = { objectId, email: input.email, enabled: input.enabled, updatedAt: this.now().toISOString() };
    await this.store.putAdmission(entry);
    // A person that is not admitted now: the open streams of the person and of the services for them end.
    if (!entry.enabled) this.sessions?.closeStreams(objectId);
    await this.audit(caller, "admin.user.upsert", { objectId, enabled: entry.enabled });
    return this.adminUser(entry);
  }

  /**
   * The MCP gateways (docs/mcp.md): `GET /v1/gateways`, and `PUT|DELETE /v1/gateways/<name>/key` for the personal key of
   * a `personKey` gateway. The key is sealed; no answer and no audit has it.
   */
  private async gatewaysRequest(request: Request, caller: Caller, id: string | undefined, action: string | undefined, method: string, length: number): Promise<Response> {
    const user = this.userOnly(caller);
    if (!id && method === "GET" && length === 2) {
      const stored = new Set((await this.store.listCredentials(user.id)).map((credential) => credential.provider));
      const list: GatewayInfo[] = [...this.gateways.values()].map((gateway) => ({
        name: gateway.name,
        auth: gateway.auth.kind,
        default: gateway.default === true,
        ...(gateway.auth.kind === "personKey"
          ? { key: stored.has(gatewayKeyProvider(gateway.name)) ? "ok" as const : "none" as const, ...(gateway.auth.login ? { login: gateway.auth.login } : {}) }
          : {}),
      }));
      return json({ gateways: list, catalog: this.mcpCatalog });
    }
    const gateway = this.gateways.get(id ?? "");
    if (!gateway) throw new HttpError(404, "not_found", `the gateways are: ${[...this.gateways.keys()].join(", ") || "(none)"}`);
    if (action !== "key" || length !== 4) throw new HttpError(404, "not_found", "use /v1/gateways/<name>/key");
    if (gateway.auth.kind !== "personKey") throw new HttpError(400, "invalid", `the gateway "${gateway.name}" takes no personal key`);
    const provider = gatewayKeyProvider(gateway.name);
    if (method === "DELETE") {
      const removed = await this.store.deleteCredential(user.id, provider);
      await this.audit(caller, "gateway.key.delete", { gateway: gateway.name, removed });
      return json({ removed });
    }
    if (method !== "PUT") throw new HttpError(405, "method_not_allowed", "use PUT or DELETE");
    const key = (await body(request)).key;
    if (typeof key !== "string" || key.trim() === "" || key.length > 4096 || /[\r\n]/.test(key)) {
      throw new HttpError(400, "invalid", "the body must be {\"key\": \"<key>\"}, one line");
    }
    await this.store.putCredential({
      userId: user.id,
      provider,
      sealed: await this.sealer.seal(key.trim(), gatewayKeyContext(user.id, gateway.name)),
      status: "ok",
      refreshAt: null,
      lastError: null,
      updatedAt: this.now().toISOString(),
    });
    await this.audit(caller, "gateway.key.put", { gateway: gateway.name });
    return json({ status: "ok" });
  }

  private userOnly(caller: Caller): User {
    if (caller.kind !== "user") {
      throw new HttpError(403, "forbidden", caller.kind === "service" ? "a service cannot use this path" : "only an engineer can do this, not a sandbox");
    }
    return caller.user;
  }

  private async listLogins(user: User) {
    const stored = new Map((await this.store.listCredentials(user.id)).map((c) => [c.provider, c]));
    const entries = [...this.adapters.entries()];
    const accounts = await Promise.all(entries.map(([provider, adapter]) => {
      const host = this.gitHosts.get((adapter as Partial<GitHost>).host ?? "");
      return host ? this.gitAccount(user, host, stored.get(provider)) : Promise.resolve({ account: null, error: null });
    }));
    return entries.map(([provider, adapter], index) => {
      const credential = stored.get(provider);
      const host = this.gitHosts.get((adapter as Partial<GitHost>).host ?? "");
      const found = accounts[index]!;
      return {
        ...(host ? { gitUser: found.account } : {}),
        ...(found.error ? { gitUserError: found.error } : {}),
        provider,
        kind: host ? "git" : "model",
        host: host?.host ?? null,
        ...(host?.rewrites ? { gitRewrites: host.rewrites() } : {}),
        // "service": the service does the login flow. "upload": the CLI does it and uploads the result.
        flow: adapter.startLogin ? "service" : "upload",
        status: credential?.status ?? "none",
        updatedAt: credential?.updatedAt ?? null,
        lastError: credential?.lastError ?? null,
      };
    });
  }

  /**
   * The provider logins of an owner: a person (`/v1/logins`), or an agent owner for an administrator
   * (`/v1/admin/agent-logins/<identity>`, docs/agent-host.md section 12.1). Null: no such path.
   */
  private async loginsRequest(request: Request, caller: Caller, user: User, id: string | undefined, action: string | undefined, method: string): Promise<Response | null> {
    if (!id && method === "GET") return json({ logins: await this.listLogins(user) });
    const provider = this.adapters.get(id ?? "");
    if (!provider) {
      throw new HttpError(404, "unknown_provider", `the providers are: ${[...this.adapters.keys()].join(", ")}`);
    }
    // An agent owner has no Git login: the Git policy of its identity is its only Git access (ADR 0005).
    if (isAgentOwner(user.id) && this.gitHosts.has((provider as Partial<GitHost>).host ?? "")) {
      throw new HttpError(400, "invalid", `an agent owner gets no Git login; the Git policy of the identity gives the access to ${provider.name}`);
    }
    if (!action && method === "DELETE") {
      const removed = await this.store.deleteCredential(user.id, provider.name);
      await this.audit(caller, "login.delete", { provider: provider.name, removed, ...(isAgentOwner(user.id) ? { owner: user.id } : {}) });
      return json({ removed });
    }
    if (!action && method === "PUT") {
      if (!provider.accept) throw new HttpError(405, "unsupported", "this provider does not permit an upload");
      let result;
      try {
        result = provider.accept((await body(request)).login);
      } catch (error) {
        throw new HttpError(400, "invalid", error instanceof Error ? error.message : String(error));
      }
      await this.saveLogin(caller, user, provider, result);
      return json({ status: "ok" });
    }
    if (action === "start" && method === "POST") return json(await this.startLogin(caller, user, provider, request));
    if (action === "poll" && method === "POST") {
      return json(await this.pollLogin(caller, user, provider, await body(request)));
    }
    return null;
  }

  /**
   * The state of a login that is not complete goes to the client as a sealed
   * ticket. Thus the service keeps no memory of it and can scale to zero.
   */
  private async startLogin(caller: Caller, user: User, provider: ProviderAdapter, request: Request) {
    if (!provider.startLogin) throw new HttpError(405, "unsupported", "do the login on your computer and upload it");
    // The Entra token of the person, for an on-behalf-of flow. Only a person's own call: never a sandbox token or a service.
    const header = request.headers.get("authorization") ?? "";
    // Never for an agent owner: the login of an agent is not made from the token of the administrator.
    const userToken = caller.kind === "user" && caller.user.id === user.id && header.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
    const started = await provider.startLogin({ userToken });
    if (started.result) {
      // The flow needed no step of the engineer: the login is complete.
      await this.saveLogin(caller, user, provider, started.result);
      return { status: "ok" };
    }
    const { prompt, pending } = started;
    const ticket = await this.sealer.seal(
      JSON.stringify({ pending, expires: this.now().getTime() + LOGIN_TTL_MS }),
      `ticket/${user.id}/${provider.name}`,
    );
    return { prompt, ticket };
  }

  private async pollLogin(caller: Caller, user: User, provider: ProviderAdapter, input: Record<string, unknown>) {
    if (typeof input.ticket !== "string") throw new HttpError(400, "invalid", 'the body needs a "ticket"');
    let state: { pending: unknown; expires: number };
    try {
      state = JSON.parse(await this.sealer.open(input.ticket, `ticket/${user.id}/${provider.name}`));
    } catch {
      throw new HttpError(400, "invalid", "the ticket is not valid for this user and provider");
    }
    if (state.expires < this.now().getTime()) throw new HttpError(410, "expired", "the login took too long; start again");

    if (!provider.pollLogin) throw new HttpError(405, "unsupported", "do the login on your computer and upload it");
    const result = await provider.pollLogin(state.pending, typeof input.input === "string" ? input.input : undefined);
    if (!result) return { status: "pending" };
    await this.saveLogin(caller, user, provider, result);
    return { status: "ok" };
  }

  private async saveLogin(caller: Caller, user: User, provider: ProviderAdapter, result: LoginResult<unknown>) {
    await this.store.putCredential({
      userId: user.id,
      provider: provider.name,
      sealed: await this.sealer.seal(JSON.stringify(result.login), `${user.id}/${provider.name}`),
      status: "ok",
      refreshAt: result.refreshAt?.toISOString() ?? null,
      lastError: null,
      updatedAt: this.now().toISOString(),
    });
    await this.audit(caller, "login.create", { provider: provider.name, ...(isAgentOwner(user.id) ? { owner: user.id } : {}) });
  }

  /**
   * Make or change the record of a sandbox. The body can have a part of the
   * fields: the other fields stay. A sandbox can change only its own record,
   * and only the endpoint and the state.
   */
  private async putSandbox(caller: Caller, sandboxId: string, input: Record<string, unknown>): Promise<SandboxEntry> {
    if (!ID_PATTERN.test(sandboxId)) throw new HttpError(400, "invalid", "the sandbox ID is not valid");
    const old = await this.store.getSandbox(caller.user.id, sandboxId);
    if (caller.kind === "sandbox") {
      if (caller.token.sandboxId !== sandboxId) throw new HttpError(403, "forbidden", "a sandbox can change only its own record");
      if (!old) throw new HttpError(404, "not_found", "the engineer must make the record first");
      input = { endpoint: input.endpoint, state: input.state };
    }
    // The agent of a computer (docs/host-agent.md, section 4.3): a Docker sandbox on that computer, with no identity.
    const computer = caller.kind === "user" ? caller.computer : undefined;
    if (computer) {
      if (!old) throw new HttpError(404, "not_found", "the control plane must make the record first");
      // Only the state, the sand-link endpoint and the credentials mode: not the name, labels, command or identity.
      // The endpoint is set one time: a stolen token cannot send the chat of a session to a different endpoint.
      if (typeof input.endpoint === "string" && old.endpoint && input.endpoint !== old.endpoint) {
        throw new HttpError(409, "conflict", "the sandbox has a sand-link endpoint already; the agent cannot change it");
      }
      input = {
        ...(input.state !== undefined ? { state: input.state } : {}),
        ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
        ...(input.credentials !== undefined ? { credentials: input.credentials } : {}),
        backend: "docker",
        location: computer.name,
      };
    }
    const backendName = typeof input.backend === "string" ? input.backend : (old?.backend ?? "");
    const identity = this.boundIdentity(
      caller.user,
      input.identity,
      old?.identity ?? null,
      this.isCloud({ backend: backendName, cloud: old?.cloud ?? null }),
      old !== undefined && old !== null,
    );
    const text = (name: string, fallback: string | undefined): string => {
      const value = input[name] === undefined ? fallback : input[name];
      if (typeof value !== "string" || value.length < 1 || value.length > 200) {
        throw new HttpError(400, "invalid", `"${name}" must be a text of 1 to 200 characters`);
      }
      return value;
    };
    const endpoint = input.endpoint === undefined ? (old?.endpoint ?? null) : input.endpoint;
    if (endpoint !== null && !isEndpointId(endpoint)) {
      throw new HttpError(400, "invalid", '"endpoint" must be an endpoint ID (64 hexadecimal characters) or null');
    }
    const command = input.command === undefined ? (old?.command ?? null) : input.command;
    if (
      command !== null &&
      !(Array.isArray(command) && command.length > 0 && command.length <= 64 &&
        command.every((part) => typeof part === "string" && part.length <= 4096))
    ) {
      throw new HttpError(400, "invalid", '"command" must be a list of 1 to 64 texts, or null');
    }
    const backend = text("backend", old?.backend);
    const location = text("location", old?.location);
    const credentialsOutside = this.credentialsOf(input.credentials, old, backend, location);
    // The labels of a sandbox that the CLI registers (0.20.0). They replace the labels of the record; not there: they stay.
    let labels: Record<string, string> | undefined;
    if (caller.kind !== "sandbox" && input.labels !== undefined) {
      try {
        // The `sand.*` labels stay: only sand sets them.
        const reserved = Object.fromEntries(Object.entries(old?.labels ?? {}).filter(([key]) => key.startsWith(RESERVED_LABEL_PREFIX)));
        labels = { ...callerLabels(input.labels), ...reserved };
      } catch (error) {
        throw new HttpError(400, "invalid", (error as Error).message);
      }
    }
    const entry: SandboxEntry = {
      userId: caller.user.id,
      sandboxId,
      name: text("name", old?.name),
      backend,
      location,
      endpoint,
      state: text("state", old?.state),
      command: command as string[] | null,
      // Only the service changes its placement.
      cloud: old?.cloud ?? null,
      identity,
      credentialsOutside,
      ...(labels ? { labels } : {}),
      createdAt: old?.createdAt ?? this.now().toISOString(),
      updatedAt: this.now().toISOString(),
    };
    // The feed selection of a sandbox that the CLI registers (docs/package-feeds.md). Not there: it stays.
    const feeds = caller.kind !== "sandbox" && input.feeds !== undefined ? this.feedSelection(input.feeds) : undefined;
    if (feeds) entry.feeds = feeds;
    const repos = caller.kind === "sandbox" ? [] : this.reposOfInput(input.repos);
    await this.store.putSandbox(entry);
    // A move by the person (a different backend or place) takes the sandbox from the service that made it: the
    // service and its sessions lose it (docs/service-callers.md).
    if (caller.kind === "user" && old?.via && (old.backend !== backend || old.location !== location)) {
      await this.store.clearSandboxVia(caller.user.id, sandboxId);
      // The sessions of the service lose the sandbox too, and their bridges end; the person gets a new chat session.
      const detached = (await this.sessions?.sandboxRemoved(caller.user.id, sandboxId, { via: old.via, reason: "the person moved the sandbox" })) ?? [];
      await this.audit(caller, "sandbox.unservice", { sandboxId, via: old.via, ...(detached.length ? { sessions: detached } : {}) });
    }
    // 0.9.6: the repositories of a checkout that `sand new --from` copied. Keys only. They go to the sandbox record
    // and to each session of the sandbox that has no repository.
    if (repos.length > 0 && this.sessions) await this.sessions.setSandboxRepos(caller.user.id, sandboxId, repos);
    if (identity !== (old?.identity ?? null)) await this.audit(caller, "identity.bind", { sandboxId, identity });
    if (credentialsOutside !== (old?.credentialsOutside ?? false) && !this.isCloud(entry)) {
      await this.audit(caller, "sandbox.credentials", { sandboxId, credentials: credentialsOutside ? "outside" : "inside", backend, location });
    }
    if (computer) await this.audit(caller, "computer.sandbox", { computerId: computer.id, sandboxId, state: entry.state });
    return entry;
  }

  /**
   * `PATCH /v1/sandboxes/{id}` (0.20.0): change the labels of a sandbox (docs/control-plane.md, "Sandbox labels"). A
   * text sets a label, null removes it. A service changes only its own sandboxes; an agent host only `agentplane.*`.
   */
  private async patchSandbox(caller: Caller, user: User, id: string, input: Record<string, unknown>): Promise<ReturnType<typeof this.view>> {
    const extra = Object.keys(input).filter((key) => key !== "labels");
    if (extra.length > 0) throw new HttpError(400, "invalid", `a sandbox PATCH changes only "labels", not: ${extra.join(", ")}`);
    const entry = await this.store.getSandbox(user.id, id);
    if (!entry || (caller.kind === "service" && entry.via !== caller.service.appId)) throw new HttpError(404, "not_found", "no such sandbox");
    if (input.labels === undefined) return this.view((await this.withStates([entry]))[0]!);
    let labels: Record<string, string>;
    try {
      labels = patchLabels(entry.labels ?? {}, input.labels);
    } catch (error) {
      throw new HttpError(400, "invalid", (error as Error).message);
    }
    if (caller.kind === "service" && caller.host) {
      const bad = Object.keys(input.labels as Record<string, unknown>).find((key) => !key.startsWith(AGENT_HOST_LABEL_PREFIX));
      if (bad !== undefined) throw new HttpError(400, "invalid", `an agent host can set only labels with the prefix "${AGENT_HOST_LABEL_PREFIX}", not "${bad}"`);
    }
    await this.store.setSandboxLabels(user.id, id, labels);
    await this.audit(caller, "sandbox.labels", { sandboxId: id, labels });
    this.states = undefined;
    return this.view((await this.withStates([{ ...entry, labels }]))[0]!);
  }

  /** The `repos` of a sandbox PUT: a list of keys (a remote URL becomes its key, and a credential in it is dropped). */
  private reposOfInput(value: unknown): { repo: string; baseBranch?: string }[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > MAX_REPOS) throw new HttpError(400, "invalid", `"repos" must be a list of at most ${MAX_REPOS} repositories`);
    const out: { repo: string; baseBranch?: string }[] = [];
    for (const entry of value) {
      const repo = typeof entry === "object" && entry !== null ? cleanRepoKey((entry as { repo?: unknown }).repo as string | undefined) : null;
      if (!repo) throw new HttpError(400, "invalid", '"repos" must have objects with a "repo" key (owner/name) or a Git remote URL');
      const branch = (entry as { baseBranch?: unknown }).baseBranch;
      out.push({ repo, ...(typeof branch === "string" && branch.length > 0 && branch.length <= 255 ? { baseBranch: branch } : {}) });
    }
    return out;
  }

  /**
   * The credentials mode of a record after a PUT. For a cloud placement, only the service changes it,
   * together with the placement. For a local placement, the CLI declares it ("outside" or "inside")
   * when the placement starts: a new record, a different backend or a different computer. Then it is
   * fixed for the placement, like the identity: a sandbox that gets its token back is not safe.
   * Not given: the old value for the same placement, and "inside" for a new placement.
   */
  private credentialsOf(value: unknown, old: SandboxEntry | null | undefined, backend: string, location: string): boolean {
    if (value !== undefined && value !== "outside" && value !== "inside") {
      throw new HttpError(400, "invalid", '"credentials" must be "outside" or "inside"');
    }
    if (this.isCloud({ backend, cloud: old?.cloud ?? null })) return old?.credentialsOutside ?? false;
    if (this.cloud && backend === this.cloud.kind) {
      if (value === "outside") throw new HttpError(409, "conflict", "the cloud backend sets the credentials mode of its placements");
      return false;
    }
    const samePlacement = old !== undefined && old !== null && old.backend === backend && old.location === location;
    if (samePlacement) {
      if (value !== undefined && (value === "outside") !== old.credentialsOutside) {
        throw new HttpError(409, "conflict", "the credentials mode of a sandbox cannot change; make a new sandbox, or move it");
      }
      return old.credentialsOutside;
    }
    return value === "outside";
  }

  private placementOf(entry: SandboxEntry): Placement {
    return { backend: this.cloud!.kind, ref: entry.cloud!.ref, generation: entry.cloud!.generation };
  }

  /**
   * The cloud placement of a sandbox of this engineer. The reference of the
   * backend comes from the store, never from the request: thus an engineer
   * cannot touch the sandbox of a different engineer.
   */
  private async cloudOf(user: User, sandboxId: string): Promise<{ entry: SandboxEntry; backend: Backend; placement: Placement }> {
    if (!this.cloud) throw new HttpError(404, "not_found", "this service makes no cloud sandboxes");
    const entry = await this.store.getSandbox(user.id, sandboxId);
    if (!entry?.cloud) throw new HttpError(404, "not_found", "no such cloud sandbox");
    return { entry, backend: this.cloud, placement: this.placementOf(entry) };
  }

  /**
   * Put the state that the cloud backend reports into the records that have a placement, and add the exact state
   * (`exact`, see `exactState`). Only a settled state (running, stopped, suspended, failed) goes into the stored record: a state in
   * change or an unknown state does not change it.
   */
  private async withStates(entries: SandboxEntry[]): Promise<Array<SandboxEntry & { exact: CloudState }>> {
    const cloud = this.cloud;
    if (!cloud || !entries.some((entry) => entry.cloud && entry.backend === cloud.kind)) {
      return entries.map((entry) => ({ ...entry, exact: this.exactState(entry, undefined) }));
    }
    if (!this.states || this.now().getTime() - this.states.at > STATES_TTL_MS) {
      try {
        const list = await cloud.list();
        this.states = { at: this.now().getTime(), byRef: new Map(list.map((info) => [info.placement.ref, info.state])) };
      } catch (error) {
        console.error("cannot read the states of the cloud sandboxes:", error instanceof Error ? error.message : error);
        return entries.map((entry) => ({ ...entry, exact: this.exactState(entry, undefined) }));
      }
    }
    const { byRef } = this.states;
    return Promise.all(
      entries.map(async (entry) => {
        if (!entry.cloud || entry.backend !== cloud.kind) return { ...entry, exact: this.exactState(entry, undefined) };
        const live = byRef.get(entry.cloud.ref);
        const state = live === undefined ? (entry.state === "retired" ? "retired" : "lost") : isSettled(live) ? live : entry.state;
        if (state === entry.state) return { ...entry, exact: this.exactState(entry, live) };
        const next = { ...entry, state, updatedAt: this.now().toISOString() };
        // A copy of the service that cannot write gives the correct answer also.
        await this.store.putSandbox(next).catch(() => undefined);
        return { ...next, exact: this.exactState(next, live) };
      }),
    );
  }

  /**
   * The exact state of a sandbox (`CloudState`) from its record, the start or the stop in progress, and the state
   * that the backend reports (`live`; undefined: not known).
   */
  private exactState(entry: SandboxEntry, live: PlacementState | undefined): CloudState {
    const change = this.transitions.get(`${entry.userId}/${entry.sandboxId}`);
    if (change) return change.action === "start" ? "starting" : "stopping";
    switch (entry.state) {
      case "creating":
      case "moving":
      case "retired":
      case "lost":
        return entry.state;
    }
    const state = live ?? entry.state;
    switch (state) {
      case "stopped":
        return entry.cloud?.desired === "running" ? "idle" : "stopped";
      case "running":
      case "starting":
      case "stopping":
      case "suspended":
      case "failed":
      case "unknown":
        return state;
      default:
        return "unknown";
    }
  }

  /**
   * Run a request that needs a running cloud sandbox (an exec, a file request). The backend refuses such a request
   * with `bad_state` before it does anything, thus the request goes to the backend first (one read of the state less),
   * and only after `bad_state` does `ensureRunning` wait or resume, and the request runs again. A start in progress:
   * `ensureRunning` first.
   */
  private async whenRunning<T>(
    caller: Caller,
    user: User,
    sandboxId: string,
    run: (found: { entry: SandboxEntry; backend: Backend; placement: Placement }) => Promise<T>,
  ): Promise<T> {
    if (this.transitions.has(`${user.id}/${sandboxId}`)) return run(await this.ensureRunning(caller, user, sandboxId, null));
    try {
      return await run(await this.cloudOf(user, sandboxId));
    } catch (error) {
      if (!(error instanceof SandError && error.code === "bad_state")) throw error;
    }
    return run(await this.ensureRunning(caller, user, sandboxId, null));
  }

  /**
   * Make sure that a cloud sandbox runs before an exec, a file request or a terminal. A start in progress: wait for
   * it. An idle sandbox (Azure stopped it after a time with no activity): resume it. A sandbox that the person
   * stopped: refuse, except with `startStopped` (a terminal). A failed or unknown state: refuse with the state that
   * the backend reports.
   */
  private async ensureRunning(
    caller: Caller,
    user: User,
    sandboxId: string,
    origin: string | null,
    options: { startStopped?: boolean } = {},
  ): Promise<{ entry: SandboxEntry; backend: Backend; placement: Placement }> {
    const change = this.transitions.get(`${user.id}/${sandboxId}`);
    if (change) await change.done.catch(() => undefined);
    const found = await this.cloudOf(user, sandboxId);
    const info = await found.backend.inspect(found.placement);
    if (!info) throw new HttpError(404, "not_found", `the sandbox "${found.entry.name}" has no compute (state: ${found.entry.state})`);
    if (info.state === "running") return found;
    const raw = info.detail ? ` (backend: ${info.detail})` : "";
    if (info.state === "failed" || info.state === "unknown") {
      throw new SandError("bad_state", `the sandbox "${found.entry.name}" is ${info.state}${raw}`);
    }
    const stoppedByPerson = found.entry.cloud?.desired !== "running";
    if (info.state === "stopping" || (stoppedByPerson && !options.startStopped)) {
      throw new SandError("bad_state", `the sandbox "${found.entry.name}" is ${info.state}${raw}; start it first (sand start ${found.entry.name})`);
    }
    // Starting, idle or suspended: a start waits for a start in progress, and resumes a stopped sandbox.
    await this.changeState(caller, user, sandboxId, "start", origin);
    return this.cloudOf(user, sandboxId);
  }

  /**
   * Make a cloud sandbox. The `sand` CLI gives the ID and the generation, and
   * it prepares the sandbox. The web app gives only a name, and asks the service to prepare it.
   */
  private async createSandbox(
    caller: Caller,
    origin: string,
    input: Record<string, unknown>,
    clone?: CloneRequest,
    recreate?: ActivityRun,
    /**
     * Not from the body of `POST /v1/sandboxes`: the `instructions` of `POST /v1/sessions`, or the kept layer of a
     * sandbox for its new compute (its `mcp` was checked when it was made, thus it is not checked again).
     */
    layer: { mcp?: KeptMcp; instructions?: string } = {},
  ): Promise<SandboxEntry> {
    // A person, or a service for its person (docs/service-callers.md). Never a sandbox.
    const user = caller.kind === "service" ? caller.user : this.userOnly(caller);
    const cloud = this.cloud;
    if (!cloud) throw new HttpError(404, "not_found", "this service makes no cloud sandboxes");
    const sandboxId = input.sandboxId === undefined ? newSandboxId() : input.sandboxId;
    if (typeof sandboxId !== "string" || !ID_PATTERN.test(sandboxId)) throw new HttpError(400, "invalid", "the sandbox ID is not valid");
    const generation = input.generation === undefined ? 1 : input.generation;
    if (typeof generation !== "number" || !Number.isInteger(generation) || generation < 1) {
      throw new HttpError(400, "invalid", '"generation" must be a whole number');
    }
    const given = (typeof input.spec === "object" && input.spec !== null ? input.spec : {}) as Partial<SandboxSpec>;
    const harness = typeof input.harness === "string" && input.harness ? input.harness : undefined;
    if (harness) getHarness(harness);
    // The labels of the sandbox (docs/control-plane.md, "Sandbox labels"). New compute (`recreate`) gets the labels of
    // the record as they are: a record from before 0.20.0 can have labels that the rules of now refuse.
    let ownLabels: Record<string, string>;
    try {
      ownLabels = recreate ? (isTextMap(given.labels) ? { ...given.labels } : {}) : given.labels === undefined ? {} : callerLabels(given.labels, "spec.labels");
    } catch (error) {
      throw new HttpError(400, "invalid", (error as Error).message);
    }
    // Deprecated (0.20.0): `spec.project` is the plain label `project`. Sand gives it no meaning.
    if (typeof given.project === "string" && given.project !== "" && ownLabels.project === undefined) {
      if (!recreate && labelProblem("project", given.project)) throw new HttpError(400, "invalid", labelProblem("project", given.project)!);
      ownLabels.project = given.project;
    }
    // The size (docs/docker-design.md, "Slice 5: decisions"): a new Azure sandbox with no limits gets the default of
    // an agent sandbox (1 core, 2 GiB, 20 GiB; its containers run on the Docker host). The kept spec holds it, thus new
    // compute keeps it. New compute (`recreate`: a roll, a start after a retirement, lost compute) of a sandbox with no
    // kept limits gets no default here: it keeps the size of the backend default (2 cores, 4 GiB), it does not shrink.
    const givenLimits = given.limits && Object.keys(given.limits).length > 0 ? given.limits : undefined;
    const limits = givenLimits ?? (!recreate && cloud.kind === "azure" ? { ...AZURE_AGENT_DEFAULT_LIMITS } : undefined);
    const spec: SandboxSpec = {
      env: isTextMap(given.env) ? given.env : undefined,
      limits,
      egress: given.egress,
      name: typeof input.name === "string" ? input.name : "",
      backend: cloud.kind,
      image: typeof input.image === "string" && input.image ? input.image : this.cloudImage,
      harness,
      labels: { ...ownLabels, "sand.owner": user.id },
    };
    validateSpec(spec);
    // The feed selection (docs/package-feeds.md, section 5.2): the profile, --feed and the defaults. New compute keeps
    // the selection of the record.
    const feeds = recreate ? undefined : this.feedSelection(given.feeds);
    if (feeds && caller.kind === "service" && !caller.host) throw new HttpError(400, "invalid", "a service cannot choose the feeds of a sandbox");
    const mcp = layer.mcp ?? this.createMcp(input.mcp);
    if (mcp && spec.egress && spec.egress.mode !== "open") {
      const hosts = Object.values(mcp.servers).flatMap((entry: McpLayerEntry) => ("url" in entry ? [new URL(entry.url).hostname] : []));
      if (hosts.length > 0 && spec.egress.mode === "deny") {
        throw new HttpError(400, "invalid", 'an MCP "url" entry needs its host in the egress: use the mode "allow-list", or a gateway');
      }
      if (hosts.length > 0) spec.egress = { ...spec.egress, allowHosts: [...new Set([...spec.egress.allowHosts, ...hosts])] };
    }
    // V5.0: a service makes a sandbox only from an allowed image, with no agent identity, no environment and no
    // egress of its own (docs/service-callers.md). Thus it gets no token of the person's agent identity, and its
    // code does not run with the sandbox token.
    // An agent host (docs/agent-host.md): the identity is the owner's identity, and only the labels "agentplane.*".
    if (caller.kind === "service" && caller.host) {
      if (input.identity !== undefined && input.identity !== null && input.identity !== caller.host.identity) {
        throw new HttpError(400, "invalid", `the identity of a sandbox of the owner "${caller.user.id}" is "${caller.host.identity}"`);
      }
      const bad = Object.keys(ownLabels).find((key) => !key.startsWith(AGENT_HOST_LABEL_PREFIX));
      if (bad !== undefined) throw new HttpError(400, "invalid", `an agent host can set only labels with the prefix "${AGENT_HOST_LABEL_PREFIX}", not "${bad}"`);
    } else if (caller.kind === "service") {
      if (input.identity !== undefined && input.identity !== null) throw new HttpError(400, "invalid", "a service cannot choose an agent identity");
    }
    if (caller.kind === "service") {
      if (given.env !== undefined) throw new HttpError(400, "invalid", "a service cannot set the environment of a sandbox");
      if (given.egress !== undefined) throw new HttpError(400, "invalid", "a service cannot set the egress of a sandbox");
      if (!this.serviceImages.has(spec.image)) throw new HttpError(400, "invalid", "a service cannot use this image; the operator allows images in SAND_SERVICE_IMAGES");
    }
    const old = await this.store.getSandbox(user.id, sandboxId);
    // A name is not unique (0.20.0): a name in use makes a new sandbox. A service makes only a new sandbox, and learns
    // no ID of the person: one answer for each conflict.
    if (caller.kind === "service" && old) {
      throw new HttpError(409, "conflict", "the sandbox cannot have this name or ID; choose a different one");
    }
    if (old?.cloud) throw new HttpError(409, "conflict", "this sandbox has a cloud placement");
    const identity = caller.kind === "service"
      ? (caller.host ? this.usableIdentity(user, caller.host.identity, caller.service.appId).name : null)
      : this.boundIdentity(user, input.identity, old?.identity ?? null, true, old !== null);

    // The parts of the spec that the person chose, for new compute after a retirement. The environment can hold
    // secrets: it is sealed for this sandbox of this person.
    // The labels live in the record (`SandboxEntry.labels`), not in the kept spec.
    const kept: KeptSpec = {
      ...(spec.limits ? { limits: spec.limits } : {}),
      ...(spec.egress ? { egress: spec.egress } : {}),
      ...(typeof input.image === "string" && input.image ? { image: input.image } : {}),
      ...(spec.env && Object.keys(spec.env).length ? { env: await this.sealer.seal(JSON.stringify(spec.env), envContext(user.id, sandboxId)) } : {}),
      ...(mcp ? { mcp } : {}),
      ...(layer.instructions ? { instructions: layer.instructions } : {}),
    };

    const run = recreate ?? this.activityRun(user.id, sandboxId, "create");
    const placement = await run.step("compute", async (log) => {
      log.line(`Making the ${cloud.kind} compute with the image ${spec.image}.`);
      return cloud.create({ sandboxId, generation, spec });
    });
    const entry: SandboxEntry = {
      userId: user.id,
      sandboxId,
      name: spec.name,
      backend: cloud.kind,
      location: this.cloudLocation,
      endpoint: null,
      state: "running",
      command: null,
      cloud: {
        ref: placement.ref, generation, image: spec.image, harness: harness ?? null, desired: "running",
        ...(networkOf(placement) ? { network: networkOf(placement) } : {}),
        ...(Object.keys(kept).length ? { spec: kept } : {}),
        ...(input.keep === true ? { keep: true } : {}),
      },
      identity,
      // The backend can add the token to the requests outside the sandbox: the sandbox gets no token.
      credentialsOutside: cloud.requestRules !== undefined,
      via: caller.kind === "service" ? caller.service.appId : (old?.via ?? null),
      labels: ownLabels,
      ...((feeds ?? old?.feeds) ? { feeds: feeds ?? old!.feeds! } : {}),
      createdAt: old?.createdAt ?? this.now().toISOString(),
      updatedAt: this.now().toISOString(),
    };
    await this.store.putSandbox(entry);
    if (identity !== (old?.identity ?? null)) await this.audit(caller, "identity.bind", { sandboxId, identity });
    this.states = undefined;
    await this.audit(caller, "sandbox.create", { sandboxId, name: spec.name, image: spec.image, backend: cloud.kind });
    if (!recreate) await this.lifecycle(caller, user.id, sandboxId, "create");
    if (input.prepare === true) return this.prepare(caller, user, entry, origin, clone, run);
    // The CLI prepares the sandbox itself (no "prepare"), but only the control plane knows the Docker host: it still
    // starts the tunnel.
    await this.startDockerTunnel(cloud, placement, run);
    return entry;
  }

  /**
   * The Docker tunnel (docs/docker-design.md, section 4): DOCKER_HOST and the tunnel client, at each create and start
   * of a cloud sandbox, with or without "prepare" (the script does not start a second client). The Docker host starts
   * at the first Docker request, not here. An image before recipe 17 has no tunnel: no Docker. Not fatal.
   */
  private async startDockerTunnel(backend: NonNullable<typeof this.cloud>, placement: Placement, run: ActivityRun): Promise<void> {
    if (!this.dockerHosts) return;
    await run.step("docker", async (log) => {
      const result = await backend.exec(placement, { argv: ["bash", "-c", DOCKER_TUNNEL_START], cwd: "/tmp" });
      const output = new TextDecoder().decode(result.stdout).trim();
      if (result.exitCode !== 0) log.line(lastLineOf(new TextDecoder().decode(result.stderr)) || `The Docker tunnel did not start (exit code ${result.exitCode}).`, "error");
      else if (output.endsWith("no-tunnel")) log.line("The image of this sandbox has no Docker tunnel (recipe 17 or later has it).");
      else log.line("The Docker tunnel listens on 127.0.0.1:2375 (DOCKER_HOST).");
    });
  }

  /** Write the MCP settings of a cloud sandbox (the control plane holds no secret of the person: no `secretEnv`). */
  private async prepareMcp(entry: SandboxEntry, origin: string, backend: NonNullable<typeof this.cloud>, placement: Placement, log?: StepLog): Promise<void> {
    const files = {
      putFile: (_name: string, path: string, data: Uint8Array, mode?: number) => backend.putFile(placement, path, data, mode),
      getFile: (_name: string, path: string) => backend.getFile(placement, path),
      exec: (_name: string, request: ExecRequest) => backend.exec(placement, request),
    };
    try {
      const kept = entry.cloud?.spec?.mcp;
      if (kept) await writeSelection(files, entry.name, kept.servers, { repository: kept.repository });
      const access = this.mcpAccess(entry);
      const outside = this.proxyMode(entry) !== null;
      const result = await syncMcp(files, entry.name, {
        gateways: {
          base: outside ? origin : null,
          relays: outside ? [...access.mcpRelays, ...access.mcpGateways] : [],
          platform: outside ? access.mcpRelays : [],
          catalog: access.mcpCatalog,
        },
        env: {},
        unattended: true,
      });
      for (const warning of result.warnings) {
        console.error(`sand: ${entry.sandboxId}: ${warning}`);
        log?.line(warning);
      }
    } catch (error) {
      console.error(`sand: ${entry.sandboxId}: the MCP settings were not written:`, error instanceof Error ? error.message : String(error));
      log?.line(`The MCP settings were not written: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }

  /**
   * The `mcp` of a create call (docs/mcp.md): `{ servers?, repository? }`. No secrets: the control plane cannot read
   * the environment of a person. A gateway entry must name a gateway or a relay with "mcp".
   */
  private createMcp(value: unknown): KeptMcp | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "invalid", '"mcp" must be { "servers": {...}, "repository": true | false }');
    const input = value as Record<string, unknown>;
    const extra = Object.keys(input).filter((key) => key !== "servers" && key !== "repository");
    if (extra.length > 0) throw new HttpError(400, "invalid", `"mcp" has unknown keys: ${extra.join(", ")}`);
    if (input.repository !== undefined && typeof input.repository !== "boolean") throw new HttpError(400, "invalid", '"mcp.repository" must be true or false');
    let servers: Record<string, McpLayerEntry>;
    try {
      servers = parseEntries(input.servers, { secrets: false, where: "mcp.servers" });
    } catch (error) {
      throw new HttpError(400, "invalid", error instanceof Error ? error.message : String(error));
    }
    const known = new Set([...this.gateways.keys(), ...[...this.services.values()].filter((service) => service.relay?.mcp === true).map((service) => service.name)]);
    for (const [name, entry] of Object.entries(servers)) {
      if ("gateway" in entry && !known.has(entry.gateway)) throw new HttpError(400, "invalid", `mcp.servers: "${name}" names an unknown gateway "${entry.gateway}"`);
    }
    return { servers, ...(input.repository === false ? { repository: false } : {}) };
  }

  /**
   * Do for a cloud sandbox what the `sand` CLI does after "new" and "start":
   * give it the sandbox token and the gateway settings, start the connection
   * program, and record the command of the agent session.
   */
  private async prepare(
    caller: Caller,
    user: User,
    entry: SandboxEntry,
    origin: string,
    clone?: CloneRequest,
    run: ActivityRun = this.activityRun(user.id, entry.sandboxId, "start"),
  ): Promise<SandboxEntry> {
    const backend = this.cloud!;
    const placement = this.placementOf(entry);
    // Each step writes a row of the activity timeline (docs/research/notes-sandbox-activity-timeline.md, slice 1).
    await run.step("connect", async (log) => {
      log.line("Writing the sandbox token, the Git settings, and the model settings.");
      const link = await connectSandbox(
        {
          putFile: (_name, path, data, mode) => backend.putFile(placement, path, data, mode),
          getFile: (_name, path) => backend.getFile(placement, path),
          exec: (_name, request) => backend.exec(placement, request),
        },
        {
          url: origin,
          logins: () => this.sandboxLogins(user),
          sandboxToken: async (id: string, options?: { fresh?: boolean }) => (await this.issueToken(caller, id, origin, { ...NO_INPUT, fresh: options?.fresh === true })).token,
          sandboxAccess: async () => ({
            identity: entry.identity, credentialsOutside: this.outside(entry), proxy: this.proxyMode(entry), mcpRelay: this.mcpRelayOf(entry), ...this.mcpAccess(entry),
            maxContextWindow: this.maxContextWindow,
          }),
          revokeSandbox: async () => 0,
          // The client settings of the package feeds (docs/package-feeds.md, section 4.4): the real URLs, no credential.
          sandboxFeeds: () => this.sandboxFeeds(entry),
        },
        { id: entry.sandboxId, name: entry.name },
        { writer: "control plane" },
      );
      for (const [provider, problem] of Object.entries(link.contextProblems ?? {})) {
        log.line(`No context window limit for ${provider}: ${problem}.`);
        console.error(`sand: no context window limit for ${provider} in ${entry.sandboxId}: ${problem}`);
      }
    });
    // The connect step only writes files through the API of the backend. The next steps need the network of the
    // sandbox: a fresh sandbox can run commands before it resolves names. Thus one bounded wait for the host of the
    // control plane (the Git proxy of its gitconfig), not a retry of each step (src/contract/sandbox-network.ts).
    const networkReady = await run.step("network", async (log) => {
      const answer = await waitForNetwork((request) => backend.exec(placement, request), origin, this.networkWait);
      if (answer.state === "ready") return true;
      if (answer.state === "unchecked") {
        log.line(answer.message);
        return true;
      }
      const skipped = [entry.identity ? "the Azure sign-in" : null, clone && clone.repos.length > 0 ? "the clones" : null].filter(Boolean);
      const text = skipped.length > 0 ? `${answer.message} Sand skipped ${skipped.join(" and ")}.` : answer.message;
      log.line(text, "error");
      if (clone && clone.repos.length > 0) await clone.progress(text, "error");
      return false;
    });
    if (entry.identity && networkReady) {
      await run.step("azure-login", async (log) => {
        log.line(`Signing in to Azure with the agent identity ${entry.identity}.`);
        const result = await backend.exec(placement, { argv: ["sh", "-c", AZURE_LOGIN], cwd: "/tmp" });
        if (result.exitCode !== 0) {
          log.line(lastLineOf(new TextDecoder().decode(result.stderr)) || `The Azure sign-in ended with the exit code ${result.exitCode}.`, "error");
        }
      });
    }
    // The MCP servers (docs/mcp.md): the entries of the create call, the catalog and the gateways. Not fatal.
    if (clone && clone.repos.length > 0) {
      // The selection of a person is the approval of the keys outside the repository list (Q4), before the clone. It
      // holds also with no network: the agent can clone later.
      await this.selectionGrants(caller, user.id, entry.sandboxId, clone.repos.map((spec) => spec.repo));
      // No network: the wait wrote the error line, and no clone runs (each would fail with the same cause).
      if (networkReady) {
        await run.step("clone", (log) => this.cloneInto(user, entry, {
          ...clone,
          progress: async (text, level) => {
            log.line(text, level);
            await clone.progress(text, level);
          },
        }));
      }
    }
    await run.step("mcp", (log) => this.prepareMcp(entry, origin, backend, placement, log));
    // The extra instructions of the harness (`instructions` of POST /v1/sessions), again at each prepare. Not fatal.
    const instructions = entry.cloud?.spec?.instructions;
    if (instructions) {
      await run.step("instructions", async (log) => {
        try {
          const changed = await writeInstructions(
            { putFile: (path, data, mode) => backend.putFile(placement, path, data, mode), getFile: (path) => backend.getFile(placement, path) },
            instructions,
          );
          log.line(changed.length > 0 ? `Writing the instructions of the harness into ${changed.join(" and ")}.` : "The instructions of the harness are in place.");
        } catch (error) {
          log.line(`The instructions of the harness were not written: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
      });
    }
    let command = entry.command;
    const harness = entry.cloud!.harness;
    const adapter = harness ? getHarness(harness, { existing: true }) : null;
    // One agent for each sandbox (docs/ui-plan.md, phase 3c): with a chat adapter, the agent is the chat session.
    const chat = adapter?.chat === true && this.sessions !== undefined && this.linkEndpoint !== undefined;
    if (harness && adapter) {
      if (harness === "omp") {
        await run.step("agent-setup", async (log) => {
          log.line("Setting up the agent omp.");
          const result = await backend.exec(placement, { argv: ["sh", "-c", OMP_SETUP_DONE], cwd: "/tmp" });
          if (result.exitCode !== 0) log.line(lastLineOf(new TextDecoder().decode(result.stderr)) || `The setup ended with the exit code ${result.exitCode}.`, "error");
        });
      }
      const argv = sessionCommand(adapter);
      command = chat ? null : harness === "claude" ? [...CLAUDE_ENV_PREFIX, ...argv] : argv;
    }
    await this.startDockerTunnel(backend, placement, run);
    let endpoint = entry.endpoint;
    if (this.linkEndpoint) {
      const linkEndpoint = this.linkEndpoint;
      endpoint = await run.step("link", async (log) => {
        log.line("Starting the connection program (sand-link).");
        const found = await ensureLink({ exec: (_name, request) => backend.exec(placement, request) }, entry.name, [linkEndpoint]);
        if (!found) log.line("The connection program gave no endpoint: the web terminal and the chat cannot connect.", "error");
        return found ?? endpoint;
      });
    }
    const next: SandboxEntry = { ...entry, command, endpoint, updatedAt: this.now().toISOString() };
    await this.store.putSandbox(next);
    if (chat && harness && endpoint) {
      // After "start" the bridge must start again: a stop ends all processes of the sandbox.
      await run.step("bridge", async (log) => {
        log.line(`Starting the chat bridge of the agent ${harness}.`);
        const { sessionId, bridge } = await this.sessions!.ensureChat(user, {
          sandboxId: entry.sandboxId, name: entry.name, backend: entry.backend, harness, via: entry.via ?? null,
          // R-7: a sandbox that an agent host made for a person: its chat session keeps the chain (the origin's grant).
          ...(caller.kind === "service" && caller.carrier && caller.chain ? { viaChain: caller.chain } : {}),
        });
        await this.audit(caller, "session.bridge", { sandboxId: entry.sandboxId, sessionId, state: bridge.state, ...(bridge.state === "failed" ? { message: bridge.message } : {}) });
        if (bridge.state === "failed") log.line(bridge.message, "error");
        else log.line(bridge.state === "running" ? "The bridge runs." : "The bridge started. The agent connects in some seconds.");
      });
    }
    return next;
  }

  /**
   * Refuse a push that changes main, master, or the default branch of the repository (docs/git.md, "Protected
   * branches"). The sandbox has no other way to GitHub, thus this rule holds for each agent. Null: the push can go.
   */
  private async guardPush(caller: Caller, host: GitHost, git: GitRequest, authorization: string, encoding: string | null, data: ArrayBuffer, prefix: string | null, trace: GitTrace): Promise<Response | null> {
    let body = new Uint8Array(data);
    trace.stage = "parse";
    try {
      if (encoding === "gzip") body = new Uint8Array(gunzipSync(body));
    } catch {
      throw new HttpError(400, "invalid", "the push request is not valid gzip");
    }
    const commands = receivePackCommands(body);
    if (!commands) throw new HttpError(403, "unreadable_push", "sand cannot read the branches of this push (for example a signed push), thus it refuses the push");
    trace.commands = commands;
    trace.stage = "guard";
    // R-15: a session with git "push-branch" pushes only branches under its prefix. Before the Git host is asked.
    if (prefix !== null) {
      const outside = outsidePrefix(commands.updates, prefix);
      if (outside.length > 0) {
        const refs = outside.map((update) => update.ref);
        await this.audit(caller, "git.push.refused", { host: host.host, repository: git.repository, refs, reason: "branch_prefix", prefix, requestId: trace.requestId });
        const message = prefixMessage(outside, prefix);
        const answer = refusedPush(commands.updates, outside, commands.capabilities, message, `outside the branch prefix ${prefix} of this session`, "another branch of this push is refused");
        if (!answer) throw new HttpError(403, "refused", message);
        return new Response(answer, { status: 200, headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
      }
    }
    // The default branch: HEAD in the advertisement of the repository. If the request fails, main and master stay protected.
    let repository: { head: string | null; empty: boolean } = { head: null, empty: false };
    try {
      const answer = await fetch(`${host.upstream}/${git.repository}/info/refs?service=git-upload-pack`, {
        headers: { authorization, "user-agent": "git/2 sand" },
        redirect: "manual",
      });
      if (answer.ok) repository = advertisedHead(new Uint8Array(await answer.arrayBuffer()));
      else await answer.body?.cancel();
    } catch {
      // Keep the default.
    }
    const refused = protectedUpdates(commands.updates, repository);
    if (refused.length === 0) return null;
    const branches = refused.map((update) => update.ref.slice(11));
    await this.audit(caller, "git.push.refused", { host: host.host, repository: git.repository, branches, requestId: trace.requestId });
    const message = `${branches.join(", ")} of ${git.repository} is protected. Sand does not push to main, master, or the default branch. Push another branch and open a pull request.`;
    const answer = refusedPush(commands.updates, refused, commands.capabilities, message);
    if (!answer) throw new HttpError(403, "refused", message);
    return new Response(answer, { status: 200, headers: { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" } });
  }

  /**
   * The Git identity of a login (docs/git.md, "The Git identity"). It is in memory: one call to the Git host
   * for each login and each instance of the service. Account null and error null: no login, so nothing to report.
   * Error set: the Git host did not give the identity; the message says why (it never has a token).
   */
  private async gitAccount(
    user: User,
    host: GitHost,
    credential: { status: string; updatedAt: string } | undefined,
  ): Promise<{ account: GitAccount | null; error: string | null }> {
    if (!host.account) return { account: null, error: null };
    const key = `${user.id}/${host.name}`;
    if (!credential || credential.status !== "ok") {
      this.accounts.delete(key);
      return { account: null, error: null };
    }
    const known = this.accounts.get(key);
    if (known && known.updatedAt === credential.updatedAt) {
      this.accounts.delete(key);
      this.accounts.set(key, known);
      return { account: known.account, error: null };
    }
    try {
      const login = await this.gitLogin(user.id, host);
      if (login === null) return { account: null, error: null };
      const account = await host.account(login);
      const fresh = await this.store.getCredential(user.id, host.name);
      this.accounts.delete(key);
      this.accounts.set(key, { updatedAt: fresh?.updatedAt ?? credential.updatedAt, account });
      if (this.accounts.size > MAX_GIT_ACCOUNT_CACHE) {
        const oldest = this.accounts.keys().next().value as string | undefined;
        if (oldest !== undefined) this.accounts.delete(oldest);
      }
      return { account, error: null };
    } catch (error) {
      return { account: null, error: this.gitUserError(error, host.host) };
    }
  }


  /**
   * The text for a failed Git identity lookup, from a fixed vocabulary. The thrown text is never passed on: it goes
   * to the sandbox file and to the client. Only a status code (digits) and the configured host name appear in it.
   */
  private gitUserError(error: unknown, host: string): string {
    const text = error instanceof Error ? error.message : "";
    if (text === "the GitHub login expired; sign in again") return "GitHub identity lookup failed: the GitHub login expired; sign in again";
    const refused = /did not give the account: HTTP (\d{3})$/.exec(text);
    if (refused) return `GitHub identity lookup failed: GitHub refused the identity lookup (HTTP ${refused[1]})`;
    if (text.endsWith("gave an account with no id or login")) return `GitHub identity lookup failed: ${host} gave an account with no id or login`;
    return "GitHub identity lookup failed";
  }

  /** The GitHub host: the host of a key `owner/name`, and of the repository list. */
  private cloneHost(): GitHost | undefined {
    return [...this.gitHosts.values()].find((host) => host.name === "github");
  }

  /**
   * The Git host and the clone address of a repository key (docs/repositories-design.md, slices R1 and R4).
   * - `owner/name`: the GitHub host. `<github host>/owner/name` too (a GHE host, or a URL of the GitHub host).
   * - `dev.azure.com/<org>/<project>/<repo>`: the Azure DevOps host, for an organization of SAND_AZURE_DEVOPS_ORGS.
   *   The address has the organization as the settings give it: the gitconfig rewrite of the sandbox matches it.
   * A text: why no host serves the key.
   */
  private cloneTarget(key: string): CloneTarget | string {
    const parts = key.split("/");
    if (parts.length === 2) {
      const host = this.cloneHost();
      if (!host) return `this control plane has no GitHub host, thus it cannot clone ${key}`;
      return { host, url: `https://${host.host}/${key}.git`, path: key, upstreamPath: encodePath(key) };
    }
    const hostName = parts[0]!.toLowerCase();
    if (hostName === "dev.azure.com") {
      const host = [...this.gitHosts.values()].find((candidate) => candidate.name === "azure-devops");
      if (!host?.upstreamPath) return `this control plane has no Azure DevOps host, thus it cannot clone ${key}`;
      const [, organization, project, repo] = parts as [string, string, string, string];
      const path = host.upstreamPath(`${organization}/${project}/_git/${repo}`);
      if (!path) return `the Azure DevOps organization "${organization}" is not one of this control plane (SAND_AZURE_DEVOPS_ORGS)`;
      const encoded = encodePath(path);
      return { host, url: `https://${host.host}/${encoded}`, path: `${organization}/${project}/${repo}`, upstreamPath: encoded };
    }
    const host = this.gitHosts.get(hostName) ?? [...this.gitHosts.values()].find((candidate) => candidate.host.toLowerCase() === hostName);
    if (host?.name === "github" && parts.length === 3) {
      const path = `${parts[1]}/${parts[2]}`;
      return { host, url: `https://${host.host}/${path}.git`, path, upstreamPath: encodePath(path) };
    }
    return `no Git host of this control plane serves ${key}`;
  }

  /**
   * R-7 (docs/agent-host.md, section 15; platform ADR 0015, decision 7): why a person cannot pay for a session that an
   * agent host makes for them, or null. The person needs a valid model login (when this control plane has a model
   * gateway) and, with `git` other than `none`, a Git login for the host of each repository of the policy. Never the
   * login of the agent: no fallback.
   */
  private async ownerLoginProblem(user: User, policy: SessionPolicy | null): Promise<string | null> {
    if (this.gateway && (await this.gatewayLogins(user.id)).length === 0) {
      return 'the person has no valid model login; the person signs in to a model provider in Sand (Settings, or "sand login <provider>"). The login of the agent is never used for a person';
    }
    if (!policy || policy.git === "none") return null;
    const seen = new Set<string>();
    const missing: GitHost[] = [];
    for (const repo of policy.repositories ?? []) {
      const target = this.cloneTarget(repo);
      if (typeof target === "string" || seen.has(target.host.host)) continue;
      seen.add(target.host.host);
      if ((await this.gitLogin(user.id, target.host)) === null) missing.push(target.host);
    }
    if (missing.length === 0) return null;
    return `the person has no Git login for ${missing.map((host) => host.host).join(", ")}; the person signs in with ${missing.map((host) => `"sand login ${host.name}"`).join(", ")}`;
  }

  /** The login of a person for a Git host, refreshed if it is due. Null: no usable login. */
  private async gitLogin(userId: string, host: GitHost): Promise<unknown | null> {
    // An agent owner has no Git login: the Git policy of its identity is its only Git access (ADR 0005).
    if (isAgentOwner(userId)) return null;
    let credential = await this.store.getCredential(userId, host.name);
    if (credential && this.isDue(credential)) {
      await this.refreshOne(userId, host.name);
      credential = await this.store.getCredential(userId, host.name);
    }
    if (!credential || credential.status !== "ok") return null;
    return JSON.parse(await this.sealer.open(credential.sealed, `${userId}/${host.name}`)) as unknown;
  }

  /**
   * The logins for the settings of a sandbox (connectSandbox). An agent owner has no Git login: the Git policy of
   * its identity is its Git access (docs/agent-host.md, section 3). So a Git host with a policy counts as a login
   * here, and the gitconfig of the sandbox sends that host to the Git proxy, as for a person with a login.
   */
  private async sandboxLogins(user: User): Promise<LoginStatus[]> {
    const logins = (await this.listLogins(user)) as LoginStatus[];
    if (!isAgentOwner(user.id)) return logins;
    return logins.map((login) =>
      login.kind === "git" && login.host && this.ownerPolicies(user.id, login.host).length > 0 ? { ...login, status: "ok" } : login,
    );
  }

  /** The Git policies of the identity of an agent owner for a Git host (docs/agent-host.md). */
  private ownerPolicies(userId: string, host: string): GitPolicy[] {
    const name = userId.slice(AGENT_OWNER_PREFIX.length);
    return this.agents?.settings.identities.find((item) => item.name === name)?.git?.[host] ?? [];
  }

  /** The repositories that the person can clone into a new sandbox (`GET /v1/repositories`). */
  private async repositories(user: User): Promise<{ host: string | null; login: "ok" | "missing"; repositories: RepositoryInfo[] }> {
    const host = this.cloneHost();
    if (isAgentOwner(user.id)) {
      // The repositories of the Git policy of the identity (docs/agent-host.md, section 4). No pattern, no login.
      const policies = host ? this.ownerPolicies(user.id, host.host) : [];
      const names = [...new Set(policies.flatMap((policy) => policy.repositories).filter((name) => !name.includes("*")))];
      return { host: host?.host ?? null, login: policies.length ? "ok" : "missing", repositories: names.map((fullName) => ({ fullName, private: true, pushedAt: null })) };
    }
    if (!host?.listRepositories) return { host: null, login: "missing", repositories: [] };
    const login = await this.gitLogin(user.id, host);
    if (login === null) return { host: host.host, login: "missing", repositories: [] };
    try {
      // The repository list of the deployment (docs/repository-approvals.md, Q4): the web shows a line for a
      // repository outside it, which the selection of the person approves for the new sandbox.
      const repositories = (await host.listRepositories(login)).map((item) => {
        const access = this.listOf(item.fullName);
        return access && !access.read ? { ...item, outsideList: true } : item;
      });
      return { host: host.host, login: "ok", repositories };
    } catch (error) {
      throw new HttpError(502, "upstream", error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Why the repository list of the deployment refuses a clone of this key at creation, or null
   * (docs/repository-approvals.md, section 4). With `outside: "ask"`, a person who selects the key approves it for
   * the new sandbox (Q4: a grant `via: "create"` before the clone); a service for a person gets `needs_approval`
   * (the person approves; nobody approves for a person). An agent host, and each caller with `outside: "deny"`:
   * refused. `runPolicy` (the new sandbox gets `policy.repositories`), and an agent host that acts for a person
   * (R-7): refused too, as the Git proxy refuses them (`not_in_deployment_list`; platform ADR 0015, decision 4).
   */
  private repoListProblem(caller: Caller, repo: string, runPolicy = false): { code: string; message: string } | null {
    const access = this.listOf(repo);
    if (!access || access.read) return null;
    const shown = displayKey(this.listKey(repo));
    if (caller.kind === "service" && caller.host) {
      return { code: "forbidden", message: `${shown} is not on the repository list of this deployment (gitRepositories); an operator can add it` };
    }
    if (runPolicy || (caller.kind === "service" && caller.carrier)) {
      return {
        code: "not_allowed",
        message: `${shown} is not on the repository list of this deployment (gitRepositories), and a run with "policy.repositories" has no person to approve it; an operator can add it`,
      };
    }
    if (access.outside === "ask" && caller.kind === "user" && !isAgentOwner(caller.user.id)) return null;
    if (access.outside === "ask" && caller.kind === "service") {
      return {
        code: "needs_approval",
        message: `${shown} is not on the repository list of this deployment (gitRepositories): the person must select it in Sand, or an operator can add it`,
      };
    }
    return { code: "not_allowed", message: `${shown} is not on the repository list of this deployment (gitRepositories); an operator can add it` };
  }

  /** The access of the repository list to a key, for `GET /v1/repositories/check`. Null: no list. */
  private listOf(repo: string): { read: boolean; write: boolean; outside: "ask" | "deny" } | null {
    return this.gitList ? { ...listAccess(this.gitList, this.listKey(repo)), outside: this.gitList.outside } : null;
  }

  /**
   * The approvals (slice A2) on the session store, or null: no list, `outside: "deny"`, or no session store yet. The
   * first call runs the one-time migration of the owned keys of the existing sandboxes (section 9); each request
   * waits for it first, thus a sandbox of the new version is never in it.
   */
  private gitApprovals(): Promise<GitAccessStore | null> {
    if (!this.gitList || this.gitList.outside !== "ask") return Promise.resolve(null);
    const sessions = this.sessionStore;
    if (!sessions) return Promise.resolve(null);
    this.gitApprovalsReady ??= (async () => {
      const approvals = new GitAccessStore(sessions.db, () => this.now(), (actor, action, detail) =>
        this.store.audit({ at: this.now().toISOString(), actor, action, detail }));
      try {
        const count = await approvals.migrateOwned(this.gitList!, (repo) => this.listKey(repo), async (userId, sandboxId) => (await this.store.getSandbox(userId, sandboxId)) !== null);
        if (count > 0) console.log(`the repository list: ${count} grants for the owned repositories of the existing sandboxes`);
      } catch (error) {
        console.error(`the migration of the owned repositories to Git grants failed: ${error instanceof Error ? error.message : "unknown error"}`);
      }
      return approvals;
    })();
    return this.gitApprovalsReady;
  }

  /**
   * The grants of a person's selection for a sandbox (Q4): each key outside the list that the person selected at
   * creation (a `--repo`, a web repository, the remote of a `--from` checkout) gets a read grant `via: "create"`.
   * Only a person: a service and an agent host never approve.
   */
  private async selectionGrants(caller: Caller, userId: string, sandboxId: string, repos: string[]): Promise<{ repo: string; grant: string }[]> {
    if (caller.kind !== "user" || isAgentOwner(caller.user.id) || caller.user.id !== userId) return [];
    const approvals = await this.gitApprovals();
    if (!approvals) return [];
    const out: { repo: string; grant: string }[] = [];
    for (const repo of repos) {
      const access = this.listOf(repo);
      if (!access || access.read) continue;
      const grant = await approvals.grantFor({ userId, sandboxId, key: this.listKey(repo), access: "read", via: "create", by: userId, actor: this.actorOf(caller) });
      if (grant) out.push({ repo, grant: grant.id });
    }
    return out;
  }

  /**
   * `/v1/git-access` and `/v1/git-grants` (docs/repository-approvals.md, section 6.7): a person's requests and grants.
   * Only a person (never a sandbox or a service), and only their own: the owner of the sandbox decides (Q6).
   */
  private async gitAccessRequest(request: Request, url: URL, caller: Caller, area: string, id: string | undefined, length: number): Promise<Response> {
    const user = this.userOnly(caller);
    const approvals = await this.gitApprovals();
    const method = request.method;
    if (area === "git-access") {
      if (!id && method === "GET") {
        const status = url.searchParams.get("status") ?? "open";
        if (!["open", "approved", "denied", "expired", "all"].includes(status)) throw new HttpError(400, "invalid", '"status" must be open, approved, denied, expired or all');
        const requests = approvals ? await approvals.requests(user.id, status === "all" ? undefined : (status as "open")) : [];
        return json({ requests });
      }
      if (id && length === 3 && method === "POST") {
        const input = await body(request);
        if (input.decision !== "approve" && input.decision !== "deny") throw new HttpError(400, "invalid", '"decision" must be "approve" or "deny"');
        if (input.scope !== undefined && input.scope !== "sandbox") {
          throw new HttpError(400, "invalid", '"scope" can only be "sandbox" in this version ("Always approve for me" comes later)');
        }
        if (!approvals) throw new HttpError(404, "not_found", "no such request");
        return json(await approvals.decide(user.id, id, input.decision, this.actorOf(caller)));
      }
    }
    if (area === "git-grants") {
      if (!id && method === "GET") {
        const sandbox = url.searchParams.get("sandbox");
        let sandboxId: string | undefined;
        if (sandbox) {
          const sandboxes = await this.store.listSandboxes(user.id);
          const found = sandboxes.find((entry) => entry.sandboxId === sandbox) ?? sandboxes.find((entry) => entry.name === sandbox)
            ?? sandboxes.find((entry) => entry.sandboxId.startsWith(sandbox));
          // Not a sandbox of the records: the text is the sandbox ID (the grants are of this person only).
          sandboxId = found?.sandboxId ?? sandbox;
        }
        return json({ grants: approvals ? await approvals.grants(user.id, sandboxId) : [] });
      }
      // The selection of a person at creation (`sand new --repo` and `--from`, after the record of the sandbox).
      if (!id && method === "POST") {
        const input = await body(request);
        const sandboxId = input.sandboxId;
        const repos = input.repos;
        if (typeof sandboxId !== "string" || !Array.isArray(repos) || repos.length > 40 || !repos.every((repo) => typeof repo === "string")) {
          throw new HttpError(400, "invalid", '"sandboxId" must be a sandbox ID and "repos" a list of at most 40 keys');
        }
        if (!(await this.store.getSandbox(user.id, sandboxId))) throw new HttpError(404, "not_found", "no such sandbox");
        const keys = [...new Set((repos as string[]).map((repo) => cleanSharedRepoKey(repo)).filter((repo): repo is string => repo !== null))];
        for (const repo of keys) {
          const problem = this.repoListProblem(caller, repo);
          if (problem) throw new HttpError(403, problem.code, problem.message);
        }
        return json({ grants: await this.selectionGrants(caller, user.id, sandboxId, keys) }, 201);
      }
      if (id && length === 3 && method === "DELETE") {
        if (!approvals) throw new HttpError(404, "not_found", "no such grant");
        return json({ grant: await approvals.revoke(user.id, id, this.actorOf(caller)) });
      }
    }
    throw new HttpError(404, "not_found", "no such path");
  }

  /**
   * The key of a spec as the Git proxy sees it: `owner/name` is on the GitHub host of the control plane, thus
   * `<host>/owner/name` for a GitHub Enterprise host (the key of `gitReadKey`).
   */
  private listKey(repo: string): string {
    const target = this.cloneTarget(repo);
    if (typeof target === "string" || target.host.name !== "github") return repo;
    return gitReadKey(target.host.host, target.path) ?? repo;
  }

  /** Check a repository through the same Git credential and Git host path used by clone and push protection. */
  private async checkRepository(user: User, input: string | null): Promise<RepositoryCheck> {
    const repo = cleanSharedRepoKey(input);
    if (!repo) throw new HttpError(400, "invalid", 'the "repo" query must be a key or a supported Git URL');

    const cacheKey = `${user.id}\u0000${repo}`;
    const cached = this.repositoryChecks.get(cacheKey);
    if (cached && cached.expiresAt > this.now().getTime()) {
      this.repositoryChecks.delete(cacheKey);
      this.repositoryChecks.set(cacheKey, cached);
      return cached.answer;
    }
    if (cached) this.repositoryChecks.delete(cacheKey);

    const target = this.cloneTarget(repo);
    let answer: RepositoryCheck;
    if (typeof target === "string") {
      answer = { repo, host: null, login: "missing", reachable: false, defaultBranch: null, cloneUrl: null };
    } else if (isAgentOwner(user.id)) {
      // An agent owner: the Git policy of its identity decides, with no call to the Git host.
      const { host } = target;
      const policies = this.ownerPolicies(user.id, host.host);
      answer = {
        repo, host: host.host, login: policies.length ? "ok" : "missing",
        reachable: findPolicy(policies, target.path, host.host) !== undefined, defaultBranch: null, cloneUrl: target.url,
      };
    } else {
      const { host } = target;
      const login = await this.gitLogin(user.id, host);
      if (login === null) {
        answer = { repo, host: host.host, login: "missing", reachable: false, defaultBranch: null, cloneUrl: target.url };
      } else {
        let response: Response;
        try {
          response = await fetch(`${host.upstream}/${target.upstreamPath}/info/refs?service=git-upload-pack`, {
            headers: { authorization: host.authorization(login), "user-agent": "git/2 sand" },
            redirect: "manual",
            signal: AbortSignal.timeout(30_000),
          });
        } catch {
          throw new HttpError(502, "host_unavailable", "the Git host is unavailable");
        }
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          await response.body?.cancel();
          answer = { repo, host: host.host, login: "ok", reachable: false, defaultBranch: null, cloneUrl: target.url };
        } else if (!response.ok) {
          await response.body?.cancel();
          throw new HttpError(502, "host_unavailable", "the Git host is unavailable");
        } else {
          try {
            const repository = advertisedHead(new Uint8Array(await response.arrayBuffer()));
            answer = { repo, host: host.host, login: "ok", reachable: true, defaultBranch: repository.head, cloneUrl: target.url };
          } catch {
            throw new HttpError(502, "host_unavailable", "the Git host is unavailable");
          }
        }
      }
    }

    if (this.gitList) answer = { ...answer, list: this.listOf(repo) };
    this.repositoryChecks.set(cacheKey, { expiresAt: this.now().getTime() + REPOSITORY_CHECK_TTL_MS, answer });
    while (this.repositoryChecks.size > MAX_REPOSITORY_CHECK_CACHE) {
      const oldest = this.repositoryChecks.keys().next().value;
      if (oldest === undefined) break;
      this.repositoryChecks.delete(oldest);
    }
    return answer;
  }

  /**
   * Clone repositories into /workspace of a new sandbox, through the Git proxy (the gitconfig of connectSandbox).
   * A failure adds an error line to the transcript; the agent starts all the same. `prepare` calls this only after
   * the network wait (step "network") found the host of the control plane.
   */
  private async cloneInto(user: User, entry: SandboxEntry, clone: CloneRequest): Promise<void> {
    // Each Git host once: is there a credential (the login of the person, or the Git policy of an agent owner)?
    const usable = new Map<string, boolean>();
    const missing = new Map<GitHost, string[]>();
    const ready: { spec: RepoSpec; target: CloneTarget }[] = [];
    for (const spec of clone.repos) {
      const target = this.cloneTarget(spec.repo);
      if (typeof target === "string") {
        await clone.progress(`No clone of ${spec.repo}: ${target}.`, "error");
        continue;
      }
      const { host } = target;
      let ok = usable.get(host.name);
      if (ok === undefined) {
        ok = isAgentOwner(user.id) ? this.ownerPolicies(user.id, host.host).length > 0 : (await this.gitLogin(user.id, host)) !== null;
        usable.set(host.name, ok);
      }
      if (ok) ready.push({ spec, target });
      else missing.set(host, [...(missing.get(host) ?? []), spec.repo]);
    }
    for (const [host, repos] of missing) {
      await clone.progress(`No clone: you have no ${host.host} login. Sign in to ${gitHostLabel(host)} under Settings, then ask the agent to clone ${repos.join(", ")}.`, "error");
    }
    const backend = this.cloud!;
    const placement = this.placementOf(entry);
    for (const { spec, target } of ready) {
      await clone.progress(`Cloning ${spec.repo}${spec.ref ? ` at ${spec.ref}` : ""}.`, "info");
      // Each field is one argument after a fixed shell text: no shell text is made from a spec (slice R1).
      for (const step of cloneSteps(target.url, spec)) {
        const result = await backend.exec(placement, { argv: ["sh", "-c", CLONE_PRELUDE, "sh", ...step], cwd: "/tmp" });
        if (result.exitCode !== 0) {
          const detail = lastLine(new TextDecoder().decode(result.stderr)) || `exit code ${result.exitCode}`;
          await clone.progress(`The clone of ${spec.repo} failed: ${detail}`, "error");
          break;
        }
      }
    }
  }

  /** The sandbox calls of the session API for one request (docs/ui-plan.md, phase 3d). */
  private sandboxHost(caller: Caller, user: User, origin: string): SandboxHost {
    return {
      cloudBackend: this.cloud && this.linkEndpoint !== undefined ? this.cloud.kind : null,
      cloneProblem: (repo) => {
        const target = this.cloneTarget(repo);
        return typeof target === "string" ? target : null;
      },
      repoListProblem: (repo, runPolicy) => this.repoListProblem(caller, repo, runPolicy),
      // R-7: a host that acts for a person; the person pays with their own logins (docs/agent-host.md, section 15).
      ...(caller.kind === "service" && caller.carrier ? { loginProblem: (policy: SessionPolicy | null) => this.ownerLoginProblem(user, policy) } : {}),
      newSandbox: async ({ repos, progress, instructions, from, labels, feeds, ...input }) => {
        // Start fresh (0.20.0): the size, the egress, the labels and the image of the old sandbox; an empty workspace.
        const source = from ? await this.store.getSandbox(user.id, from) : null;
        if (from && (!source || (caller.kind === "service" && source.via !== caller.service.appId))) throw new HttpError(404, "not_found", "no such sandbox");
        const kept = source?.cloud?.spec;
        const spec = {
          ...(kept?.limits ? { limits: kept.limits } : {}),
          // A service cannot set the egress: its sandboxes have the default egress.
          ...(kept?.egress && caller.kind !== "service" ? { egress: kept.egress } : {}),
          ...(labels ?? source?.labels ? { labels: labels ?? source?.labels } : {}),
          // The feed selection: the request's, else that of the old sandbox (start fresh).
          ...((feeds ?? source?.feeds) ? { feeds: feeds ?? source!.feeds } : {}),
        };
        const entry = await this.createSandbox(
          caller, origin,
          { ...input, ...(kept?.image ? { image: kept.image } : {}), ...(Object.keys(spec).length ? { spec } : {}), prepare: true },
          { repos, progress }, undefined, instructions ? { instructions } : {},
        );
        return { endpoint: entry.endpoint };
      },
      ...(this.hostDialer && caller.kind === "user" && !caller.computer
        ? {
            computerProblem: async (computerId: string) => {
              try {
                const computer = await this.liveComputer(user.id, computerId);
                if (!sameRelease(computer.version, VERSION)) {
                  return `the computer "${computer.name}" runs sand ${computer.version}, and the control plane is sand ${VERSION}: run "sand update", then "sand host enable", on the computer`;
                }
                return null;
              } catch (error) {
                return error instanceof Error ? error.message : String(error);
              }
            },
            computerSandbox: (input: ComputerSandboxInput) => this.computerSandbox(caller, user, input),
          }
        : {}),
      checkMcp: (value) => {
        this.createMcp(value);
      },
      checkFeeds: (selection) => {
        this.feedSelection(selection);
      },
      startSandbox: async (sandboxId) => {
        // A service starts only a sandbox that it made.
        if (caller.kind === "service" && (await this.store.getSandbox(user.id, sandboxId))?.via !== caller.service.appId) {
          throw new HttpError(404, "not_found", "no such sandbox");
        }
        // A sandbox on a computer (docs/host-agent.md, section 7): the agent of the computer starts it.
        const computer = await this.store.computerOfSandbox(user.id, sandboxId);
        if (computer) return this.startComputerSandbox(caller, user, sandboxId, computer);
        await this.changeState(caller, user, sandboxId, "start", origin);
      },
      recreateSandbox: async ({ sandboxId, harness, progress }) => {
        if (caller.kind === "service" && (await this.store.getSandbox(user.id, sandboxId))?.via !== caller.service.appId) {
          throw new HttpError(404, "not_found", "no such sandbox");
        }
        return this.recreateSandbox(caller, user, sandboxId, origin, harness, progress);
      },
      // E8a: the stop after a park (the disk stays). The same rule as `startSandbox` for a service.
      stopSandbox: async (sandboxId) => {
        if (caller.kind === "service" && (await this.store.getSandbox(user.id, sandboxId))?.via !== caller.service.appId) {
          throw new HttpError(404, "not_found", "no such sandbox");
        }
        // A sandbox on a computer (docs/host-agent.md, section 7): the agent of the computer stops it.
        const computer = await this.store.computerOfSandbox(user.id, sandboxId);
        if (computer) return this.stopComputerSandbox(caller, user, sandboxId, computer);
        await this.changeState(caller, user, sandboxId, "stop", null);
      },
    };
  }

  /**
   * New compute for a cloud sandbox with no compute (retired) or lost compute: the same sandbox ID, name and identity,
   * and the kept spec (environment, limits, egress, labels, and the image if the person chose one; else the current
   * cloud image). A record from before the kept spec gets the defaults. The prepare starts the bridge, and the bridge
   * restores the last checkpoint of the session. One at a time for a sandbox: a second call waits for the first and
   * gets its result (`recreating`).
   */
  private async recreateSandbox(
    caller: Caller,
    user: User,
    sandboxId: string,
    origin: string,
    harness: string,
    progress: (text: string, level: "info" | "error") => Promise<void>,
  ): Promise<boolean> {
    const key = `${user.id}/${sandboxId}`;
    const current = this.recreating.get(key);
    if (current) return current;
    const done = this.recreateOnce(caller, user, sandboxId, origin, harness, progress);
    this.recreating.set(key, done);
    try {
      return await done;
    } finally {
      if (this.recreating.get(key) === done) this.recreating.delete(key);
    }
  }

  /** The work of `recreateSandbox`. */
  private async recreateOnce(
    caller: Caller,
    user: User,
    sandboxId: string,
    origin: string,
    harness: string,
    progress: (text: string, level: "info" | "error") => Promise<void>,
  ): Promise<boolean> {
    const cloud = this.cloud;
    const entry = await this.store.getSandbox(user.id, sandboxId);
    if (!cloud || !entry || entry.backend !== cloud.kind) throw new HttpError(404, "not_found", "no such cloud sandbox");
    const run = this.activityRun(user.id, sandboxId, "recreate");
    // The same generation: the record of the CLI finds the new compute (src/backends/control.ts, inspect).
    const generation = entry.cloud?.generation ?? 1;
    // Read the kept spec before the removal of the old placement: the removal changes the record.
    const kept = entry.cloud?.spec;
    const keep = entry.cloud?.keep === true;
    // A hold of the automatic roll (`sand roll --hold`) stays on the new compute.
    const holdRoll = entry.cloud?.holdRoll === true;
    const env = kept?.env ? (JSON.parse(await this.sealer.open(kept.env, envContext(user.id, sandboxId))) as Record<string, string>) : undefined;
    if (entry.cloud) {
      // Lost compute: make sure that it is gone. Compute that exists stays.
      if (await cloud.inspect(this.placementOf(entry)).catch(() => null)) return false;
      await this.removePlacement(caller, user, sandboxId, false);
    }
    await this.createSandbox(
      caller,
      origin,
      {
        sandboxId, generation, name: entry.name, harness: entry.cloud?.harness ?? harness, prepare: true, keep,
        ...(kept?.image ? { image: kept.image } : {}),
        // The labels of the record now (a record from before 0.20.0: its kept labels and `project`, see labelsOfRow).
        spec: { limits: kept?.limits, egress: kept?.egress, labels: entry.labels ?? {}, env },
      },
      { repos: [], progress },
      run,
      // The MCP entries and the instructions of the create call stay for the life of the sandbox.
      { ...(kept?.mcp ? { mcp: kept.mcp } : {}), ...(kept?.instructions ? { instructions: kept.instructions } : {}) },
    );
    if (holdRoll) {
      const made = await this.store.getSandbox(user.id, sandboxId);
      if (made?.cloud && !made.cloud.holdRoll) await this.store.putSandbox({ ...made, cloud: { ...made.cloud, holdRoll: true } });
    }
    await this.audit(caller, "sandbox.recreate", { sandboxId, generation });
    await this.lifecycle(caller, user.id, sandboxId, "recreate");
    return true;
  }

  /**
   * Retire the compute of a cloud sandbox and keep the work (docs/session-state.md, section 5): the final checkpoint of
   * its chat session, then the removal of the placement. The record and the session stay. The next prompt makes new
   * compute, and the bridge restores the checkpoint.
   */
  private async retireSandbox(
    caller: Caller,
    user: User,
    sandboxId: string,
    origin: string,
    options: { interrupt: boolean; waitSeconds?: number; idleSince?: string },
  ) {
    const { entry } = await this.cloudOf(user, sandboxId);
    if (!this.sessions) throw new HttpError(501, "not_implemented", "this control plane has no sessions");
    // The chat session of an archived sandbox is archived too; its work is retired the same way.
    const archived = (await this.sessionStore?.sandboxArchived(user.id, sandboxId)) ?? false;
    const released = await this.sessions.releaseSandbox(user.id, sandboxId, { ...options, archived });
    if (!released.checkpoint) {
      await this.sessions.releaseSandbox(user.id, sandboxId, { abort: true });
      throw new HttpError(409, "no_checkpoint", `the sandbox "${entry.name}" has no chat session with a checkpoint; retirement would lose the work`);
    }
    // The compute goes; the record keeps its placement with the state "retired", thus new compute gets the same generation.
    await this.relayGrants?.endFor(user.id, sandboxId, "sandbox retired", this.actorOf(caller), { agent: "gone", host: "gone" });
    await this.dockerHosts?.removeFor(entry);
    try {
      await this.cloud!.remove(this.placementOf(entry), { keepState: false, sandboxId });
    } catch (error) {
      if (!(error instanceof SandError && error.code === "not_found")) throw error;
    }
    this.states = undefined;
    const { dockerHost: _dockerHost, ...placement } = entry.cloud!;
    await this.store.putSandbox({ ...entry, cloud: placement, state: "retired", endpoint: null, updatedAt: this.now().toISOString() });
    await this.audit(caller, "sandbox.retire", {
      sandboxId,
      sessionId: released.sessionId,
      checkpoint: released.checkpoint.id,
      ...(options.idleSince ? { automatic: true, idleSince: options.idleSince } : {}),
    });
    await this.lifecycle(caller, user.id, sandboxId, "retire", {
      automatic: options.idleSince !== undefined,
      message: options.idleSince ? `No activity since ${options.idleSince}. The work is in the checkpoint ${released.checkpoint.id}.` : `The work is in the checkpoint ${released.checkpoint.id}.`,
    });
    await this.sessions.sandboxRetired(user.id, sandboxId, this.sandboxHost(caller, user, origin), options.idleSince);
    return released;
  }

  /**
   * The sandbox can move to the current image by itself: a cloud sandbox with compute, made with the default image
   * (a sandbox with an image of its own keeps it), and no hold (`sand roll --hold`).
   */
  private async rollDue(userId: string, sandboxId: string): Promise<boolean> {
    const entry = await this.store.getSandbox(userId, sandboxId);
    if (!this.cloud || !entry || entry.backend !== this.cloud.kind || !entry.cloud) return false;
    if (entry.state === "retired" || entry.state === "lost" || entry.cloud.holdRoll || entry.cloud.spec?.image) return false;
    return true;
  }

  /**
   * New compute on the current image for a cloud sandbox, with its work (docs/sandbox-updates-and-names.md, part 2):
   * the retirement (final checkpoint), then new compute with the kept spec. The new bridge restores the session.
   * A sandbox with an image of its own gets that image again.
   */
  async rollSandbox(userId: string, sandboxId: string, options: { interrupt: boolean; waitSeconds?: number }): Promise<{ checkpoint: { id: string; at: string } | null }> {
    const user = await this.store.getUser(userId);
    const origin = this.publicUrl ?? this.lastOrigin;
    if (!user || !origin) throw new HttpError(409, "conflict", "the control plane does not know its address yet");
    const caller: Caller = { kind: "user", user };
    const entry = await this.store.getSandbox(userId, sandboxId);
    let checkpoint: { id: string; at: string } | null = null;
    if (entry?.state !== "retired" && entry?.state !== "lost") {
      checkpoint = (await this.retireSandbox(caller, user, sandboxId, origin, options)).checkpoint;
    }
    const harness = entry?.cloud?.harness ?? "omp";
    const sessionId = await this.sessionStore?.chatSessionOnSandbox(userId, sandboxId).catch(() => null);
    const progress = async (text: string, level: "info" | "error") => {
      if (sessionId && level === "error") await this.sessions?.noticeFor(sessionId, text, level).catch(() => undefined);
    };
    await this.recreateSandbox(caller, user, sandboxId, origin, harness, progress);
    await this.audit(caller, "sandbox.roll", { sandboxId, image: IMAGE_VERSION });
    return { checkpoint };
  }

  /**
   * Retire the compute of each cloud sandbox with no activity for the auto-retire time (SAND_AUTO_RETIRE_HOURS): no
   * prompt, no turn, no event of its chat session, and no open terminal. Not a sandbox with `keep` (`sand keep`). Only a sandbox whose chat
   * session has a checkpoint: the work stays, and the next prompt or `sand start` makes new compute. The service calls
   * this on a timer (only the writer). Return the IDs of the retired sandboxes.
   */
  async retireIdle(): Promise<string[]> {
    const cloud = this.cloud;
    const sessions = this.sessionStore;
    const origin = this.publicUrl ?? this.lastOrigin;
    if (!this.autoRetireMs || !cloud || !sessions || !this.sessionApi || !origin || this.retiringIdle) return [];
    this.retiringIdle = true;
    const retired: string[] = [];
    try {
      const cutoff = this.now().getTime() - this.autoRetireMs;
      const before = new Date(cutoff).toISOString();
      for (const candidate of await sessions.idleCloudSandboxes(cloud.kind, before, cutoff)) {
        try {
          const entry = await this.store.getSandbox(candidate.userId, candidate.sandboxId);
          // Only compute that is there: not retired, not lost, not a sandbox of another backend. Not a sandbox with `keep`.
          if (!entry || entry.backend !== cloud.kind || !entry.cloud || entry.state === "retired" || entry.state === "lost") continue;
          if (entry.cloud.keep) continue;
          const user = await this.store.getUser(candidate.userId);
          if (!user) continue;
          // The owner is the caller: a later prompt makes new compute for the owner. The audit says "automatic".
          await this.retireSandbox({ kind: "user", user }, user, candidate.sandboxId, origin, { interrupt: false, waitSeconds: 0, idleSince: candidate.lastActivity });
          retired.push(candidate.sandboxId);
          console.log(`auto-retire: the sandbox ${candidate.sandboxId} had no activity since ${candidate.lastActivity}; its compute is removed`);
        } catch (error) {
          console.error(`auto-retire of the sandbox ${candidate.sandboxId} failed: ${error instanceof Error ? error.message : "unknown error"}`);
        }
      }
    } catch (error) {
      console.error(`auto-retire sweep failed: ${error instanceof Error ? error.message : "unknown error"}`);
    } finally {
      this.retiringIdle = false;
    }
    return retired;
  }

  /**
   * Stop or start a cloud sandbox. With an origin, prepare the sandbox after the start. One change of a sandbox at a
   * time: a start during a start waits for it and gives its result (if it prepares the sandbox when this call asks
   * for that); any other change waits for the change in progress, then runs.
   */
  private async changeState(caller: Caller, user: User, sandboxId: string, action: "stop" | "start", origin: string | null): Promise<SandboxEntry> {
    const key = `${user.id}/${sandboxId}`;
    for (let current = this.transitions.get(key); current; current = this.transitions.get(key)) {
      const result = await current.done.catch(() => null);
      if (result && current.action === action && (current.prepare || origin === null)) return result;
    }
    const done = this.applyState(caller, user, sandboxId, action, origin);
    const change = { action, prepare: origin !== null, done };
    this.transitions.set(key, change);
    try {
      return await done;
    } finally {
      if (this.transitions.get(key) === change) this.transitions.delete(key);
    }
  }

  /** The rules of a sandbox that just started (see `applyState`). */
  private async startRules(user: User, entry: SandboxEntry, origin: string | null): Promise<void> {
    const address = origin ?? this.publicUrl ?? this.lastOrigin;
    if (this.proxyMode(entry) !== "cloud" || !entry.rules || !address) return;
    await this.policyToken({ kind: "user", user }, entry, address, NO_INPUT).catch((error: unknown) =>
      console.error(`egress tickets: the rules of the sandbox ${entry.sandboxId} were not set at its start: ${error instanceof Error ? error.message : error}`),
    );
  }

  /** The work of `changeState`. */
  private async applyState(caller: Caller, user: User, sandboxId: string, action: "stop" | "start", origin: string | null): Promise<SandboxEntry> {
    const found = await this.cloudOf(user, sandboxId);
    const { backend, placement } = found;
    // The desired state first: an exec during the stop must not resume the sandbox.
    const entry: SandboxEntry = { ...found.entry, cloud: { ...found.entry.cloud!, desired: action === "stop" ? "stopped" : "running" } };
    await this.store.putSandbox(entry);
    this.states = undefined;
    const run = action === "start" ? this.activityRun(user.id, sandboxId, "start") : null;
    if (run) await run.step("start", () => backend.start(placement));
    else {
      // The relay grants of the sandbox end while both sides still run (the allow file, the rules).
      await this.relayGrants?.endFor(user.id, sandboxId, "sandbox stopped", this.actorOf(caller), { agent: "running", host: "running" });
      await backend.stop(placement);
      // The Docker host stops with its sandbox; a failure here must not fail the stop (the sweep stops it later).
      await this.dockerHosts?.stopFor(entry).catch((error: unknown) =>
        console.error(`the stop of the Docker host of the sandbox ${sandboxId} failed: ${error instanceof Error ? error.message : error}`),
      );
    }
    this.states = undefined;
    const next: SandboxEntry = { ...entry, state: action === "stop" ? "stopped" : "running", updatedAt: this.now().toISOString() };
    await this.store.putSandbox(next);
    await this.audit(caller, `sandbox.${action}`, { sandboxId });
    await this.lifecycle(caller, user.id, sandboxId, action);
    // A started sandbox gets rules with a ticket that holds (src/control/egress-ticket.ts) before it is used: a ticket
    // ends while the sandbox is stopped, and the sweep does not renew a stopped sandbox. The rules stay when the
    // ticket holds. Not fatal here: the token request of `prepare` or of the CLI tries again.
    if (run) await this.startRules(user, next, origin);
    if (run && origin) return this.prepare(caller, user, next, origin, undefined, run);
    // A start with no "prepare" (the CLI): the tunnel client of a sandbox that was suspended or made again.
    if (run) await this.startDockerTunnel(backend, placement, run);
    return next;
  }

  /**
   * Delete a sandbox: the placement, the tokens and the record. Its sessions lose it (archived, no sandbox), thus a
   * later sandbox with the same ID is not theirs (docs/service-callers.md).
   */
  private async deleteSandbox(caller: Caller, user: User, id: string): Promise<number> {
    await this.deleteComputerSandbox(caller, user, id);
    await this.store.removeComputerSandbox(user.id, id);
    await this.removePlacement(caller, user, id, false);
    const revoked = await this.store.revokeSandbox(user.id, id, this.now().toISOString());
    const removed = await this.store.deleteSandbox(user.id, id);
    const detached = (await this.sessions?.sandboxRemoved(user.id, id)) ?? [];
    // The Git grants of the sandbox end, and its open requests expire (docs/repository-approvals.md, section 6.5).
    await (await this.gitApprovals())?.sandboxRemoved(user.id, id, this.actorOf(caller));
    await this.audit(caller, "sandbox.revoke", { sandboxId: id, revoked, removed, ...(detached.length ? { sessions: detached } : {}) });
    return revoked;
  }

  /** Remove the cloud placement of a sandbox. The record and the tokens stay. Return false if there was none. */
  private async removePlacement(caller: Caller, user: User, sandboxId: string, keepState: boolean): Promise<boolean> {
    const entry = await this.store.getSandbox(user.id, sandboxId);
    if (!this.cloud || !entry?.cloud) return false;
    await this.relayGrants?.endFor(user.id, sandboxId, "sandbox removed", this.actorOf(caller), { agent: "gone", host: "gone" });
    await this.dockerHosts?.removeFor(entry);
    try {
      await this.cloud.remove(this.placementOf(entry), { keepState, sandboxId });
    } catch (error) {
      // The placement is not there: the result is the same.
      if (!(error instanceof SandError && error.code === "not_found")) throw error;
    }
    this.states = undefined;
    // The placement can be the rollback copy of a sandbox that runs on a computer now:
    // then the credentials mode and the rules of the local placement stay.
    const current = this.isCloud(entry);
    await this.store.putSandbox({
      ...entry,
      cloud: null,
      ...(current ? { credentialsOutside: false, endpoint: null, state: "stopped" } : {}),
      updatedAt: this.now().toISOString(),
    });
    // The rules went away with the placement, thus their token has no use. Its children stay valid.
    let revoked = 0;
    if (entry.rules && entry.rules.ref === entry.cloud.ref) {
      await this.store.setSandboxRules(user.id, sandboxId, null);
      revoked = await this.store.replaceSandboxToken(entry.rules.hash, null, this.now().toISOString());
    }
    await this.audit(caller, "sandbox.remove", { sandboxId, ref: entry.cloud.ref, keepState, ...(revoked ? { revoked } : {}) });
    await this.lifecycle(caller, user.id, sandboxId, "remove", { message: "The compute is removed. The record stays." });
    return true;
  }

  /**
   * Start the chat bridge of a session in its sandbox: `sand-bridge-start <session> <harness> -` through sand-link
   * (see `bridgeStartArgv`).
   * The script does nothing when the bridge runs. It gives "started" or "running". Preview.
   */
  private async startBridge(link: Link, userId: string, session: Session): Promise<string> {
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(session.harness)) throw new Error(`the harness name "${session.harness}" is not valid`);
    const entry = await this.store.getSandbox(userId, session.currentSandboxId ?? "");
    // The session of a service runs only in a sandbox of that service (docs/service-callers.md); no name in the error.
    if (!entry || (session.via && entry.via !== session.via)) throw new Error("the sandbox of the session has no record");
    if (!entry.endpoint) throw new Error(`the sandbox has no connection program; run "sand agent ${entry.name}" on your computer`);
    // Azure may stop an idle guest while processes remain in Memory mode; resume it before using sand-link.
    if (this.isCloud(entry)) await this.cloud!.start(this.placementOf(entry));
    await this.keepAlive(entry);
    let result;
    try {
      result = await execInSandbox(link, entry.endpoint, bridgeStartArgv(session.id, session.harness));
    } catch (error) {
      throw new Error(`no connection to the sandbox "${entry.name}": ${error instanceof Error ? error.message : error}`);
    }
    const last = lastLine(result.output);
    if (result.exitCode !== 0) {
      throw new Error(`the chat bridge did not start in "${entry.name}": ${last || `exit code ${result.exitCode}`}. The image must have recipe 7 or later`);
    }
    return last === "running" ? "running" : "started";
  }

  /** The record of a sandbox that a terminal can connect to. */
  private async terminalEntry(userId: string, sandboxId: string): Promise<SandboxEntry> {
    if (this.linkEndpoint === undefined) throw new HttpError(404, "not_found", "this service opens no terminals");
    const entry = await this.store.getSandbox(userId, sandboxId);
    if (!entry) throw new HttpError(404, "not_found", "no such sandbox");
    if (!entry.endpoint) {
      throw new HttpError(409, "no_endpoint", `the sandbox has no connection program; run "sand agent ${entry.name}" on your computer`);
    }
    return entry;
  }

  /**
   * The start of a terminal connection of the web app. A browser cannot send a
   * header with a WebSocket, thus the ticket from "POST /v1/sandboxes/<id>/terminal"
   * is the proof of the engineer. Throws an HttpError, and `fetch` makes the answer.
   */
  async openTerminal(sandboxId: string, ticket: string): Promise<SandboxEntry> {
    let state: { userId: string; sandboxId: string; expires: number };
    try {
      state = JSON.parse(await this.sealer.open(ticket, "terminal"));
      if (!state || typeof state.userId !== "string" || typeof state.expires !== "number" || !Number.isFinite(state.expires)) {
        throw new Error("invalid terminal ticket");
      }
    } catch {
      throw new HttpError(401, "unauthenticated", "the ticket is not valid");
    }
    if (state.sandboxId !== sandboxId) throw new HttpError(401, "unauthenticated", "the ticket is for a different sandbox");
    if (state.expires < this.now().getTime()) throw new HttpError(401, "unauthenticated", "the ticket is too old; get a new ticket");
    await this.requireAllowedUser(state.userId);
    // No write here: a WebSocket request cannot be sent again when this instance is not the writer.
    return this.terminalEntry(state.userId, sandboxId);
  }

  /**
   * Tell the cloud provider that a sandbox is in use. The provider stops a
   * sandbox that gets no request for some minutes, and it does not count the
   * data of a terminal. Thus an open terminal calls this at an interval.
   */
  /**
   * Check a request for the Docker tunnel (`GET /docker/v1/<port>`, a WebSocket; docs/docker-design.md, section 4):
   * the token of a cloud sandbox with compute. The egress proxy adds the token, thus the sandbox holds none. The port
   * is the broker port or another port; the Docker host refuses a port that the broker did not record.
   */
  async openDockerTunnel(request: Request, portText: string): Promise<{ entry: SandboxEntry; port: number; options: DockerTunnelOptions }> {
    if (!this.dockerHosts) throw new HttpError(404, "not_found", "this control plane has no Docker hosts");
    const port = Number(portText);
    if (!/^[0-9]{1,5}$/.test(portText) || port < 1 || port > 65535) throw new HttpError(400, "invalid", "the port is not valid");
    const query = new URL(request.url).searchParams;
    const container = query.get("container") ?? "";
    if (container && !/^[0-9a-f]{12,64}$/.test(container)) throw new HttpError(400, "invalid", "the container ID is not valid");
    const options: DockerTunnelOptions = { ...(query.get("passive") === "1" ? { passive: true } : {}), ...(container ? { container } : {}) };
    const caller = await this.authenticate(request);
    if (caller.kind !== "sandbox") throw new HttpError(403, "forbidden", "only a sandbox can open its Docker tunnel");
    const entry = await this.store.getSandbox(caller.user.id, caller.token.sandboxId);
    if (!entry || !this.isCloud(entry) || entry.state === "retired" || entry.state === "lost") {
      throw new HttpError(409, "conflict", "the sandbox has no cloud compute; it has no Docker host");
    }
    return { entry, port, options };
  }

  /** The sandbox of the caller (a sandbox token) for the Docker routes: a cloud sandbox with compute. */
  private async dockerCaller(request: Request): Promise<SandboxEntry> {
    if (!this.dockerHosts) throw new HttpError(404, "not_found", "this control plane has no Docker hosts");
    const caller = await this.authenticate(request);
    if (caller.kind !== "sandbox") throw new HttpError(403, "forbidden", "only a sandbox can use its Docker host");
    const entry = await this.store.getSandbox(caller.user.id, caller.token.sandboxId);
    if (!entry || !this.isCloud(entry) || entry.state === "retired" || entry.state === "lost") {
      throw new HttpError(409, "conflict", "the sandbox has no cloud compute; it has no Docker host");
    }
    return entry;
  }

  /**
   * `POST /docker/v1/connect` `{ endpoint }` (docs/docker-design.md, "The tunnel through a relay in the VNet (design)",
   * slices 1 and 2): the mode of the Docker tunnel for this sandbox. `{ mode: "exec" }` unless SAND_DOCKER_TUNNEL=relay;
   * then the control plane makes or starts the Docker host, makes the grant (a record and an audit row), sets the relay
   * rules of both sides, starts the listener with the endpoints of the live grants of the Docker host, and answers
   * `{ mode: "relay", url, endpoint, grant }`. A Docker host with an image before sand-iroh, a listener that does not
   * start, or a sandbox whose rules the control plane does not set, gives "exec" (the exec tunnel still works).
   */
  private async dockerConnect(request: Request): Promise<Response> {
    const entry = await this.dockerCaller(request);
    const input = await body(request);
    const endpoint = typeof input.endpoint === "string" ? input.endpoint.trim().toLowerCase() : "";
    if (!ENDPOINT_ID.test(endpoint)) throw new HttpError(400, "invalid", "endpoint must be the endpoint ID of the sandbox (64 hexadecimal characters)");
    const grants = this.relayGrants;
    // The answer "exec" has its reason, for the log of the client; in the relay mode the control plane logs it too.
    const exec = (reason: string, error = false) => {
      if (grants) (error ? console.error : console.log)(`docker hosts: the sandbox ${entry.sandboxId} gets the exec tunnel: ${reason}`);
      return json({ mode: "exec", reason } satisfies DockerConnectAnswer);
    };
    if (!grants) return exec("the relay mode is off (SAND_DOCKER_TUNNEL is not relay)");
    // The relay needs the header of the egress proxy: only a sandbox whose rules the control plane sets.
    if (this.proxyMode(entry) !== "cloud") return exec("the control plane does not set the egress rules of this sandbox");
    // With a VNet connection, only a sandbox and a Docker host made in it reach the relay. An older one (made before
    // the setting) uses the exec tunnel.
    if (this.vnetConnection && !this.inVnet(entry)) return exec("the sandbox or its Docker host is not in the VNet of the relay (made before it)");
    try {
      const relay = await grants.connect(entry, endpoint, `sandbox:${entry.sandboxId}`);
      if (!relay) return exec("the image of the Docker host has no sand-iroh (before image recipe 19)");
      return json({ mode: "relay", ...relay } satisfies DockerConnectAnswer);
    } catch (error) {
      // The Docker host cannot start: that is the error of the exec tunnel too.
      if (error instanceof SandError && error.code === "bad_state") throw error;
      return exec(`the relay did not start: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`, true);
    }
  }

  /** True: the sandbox and its Docker host (if it has one) are in the VNet connection of the control plane. */
  private inVnet(entry: SandboxEntry): boolean {
    const cloud = entry.cloud;
    if (!cloud || cloud.network !== this.vnetConnection) return false;
    return !cloud.dockerHost || cloud.dockerHost.network === this.vnetConnection;
  }

  /**
   * `POST /docker/v1/use` `{ grant }`: a client of the relay mode uses the Docker host (see DockerHostManager.use). The
   * grant must hold, with the caller as its audience and the current Docker host of the caller as its source.
   */
  private async dockerUse(request: Request): Promise<Response> {
    const entry = await this.dockerCaller(request);
    const input = await body(request);
    if (!this.relayGrants || !(await this.relayGrants.useGrant(entry, input.grant))) {
      throw new HttpError(404, "not_found", "the grant is not known");
    }
    return json({ running: await this.dockerHosts!.use(entry) });
  }

  /** Stop the idle Docker hosts, and end the relay grants that expired (a timer of the writer). */
  async sweepDockerHosts(): Promise<void> {
    const result = await this.dockerHosts?.sweep();
    for (const id of result?.stopped ?? []) console.log(`docker hosts: the Docker host of the sandbox ${id} is stopped (no use)`);
    for (const id of result?.removed ?? []) console.log(`docker hosts: the Docker host of the sandbox ${id} is removed (no record)`);
    const expired = await this.relayGrants?.sweepExpired().catch((error: unknown) => {
      console.error(`relay grants: the sweep of the expired grants failed: ${error instanceof Error ? error.message : error}`);
      return [];
    });
    for (const id of expired ?? []) console.log(`relay grants: the grant ${id} expired`);
    // The real state of the relay: a relay that runs with no live grant stops (also after a restart of the service).
    await this.relayLife?.sweep();
  }

  /**
   * Renew the egress tickets (src/control/egress-ticket.ts) before they end: a timer of the writer calls this each
   * minute (src/control/serve.ts). For each running sandbox whose ticket ends within EGRESS_RENEW_MS, or whose rules are
   * of 0.31 or before (they hold the sandbox token), the rules are set again with the existing token request of its owner
   * (a new record, a new ticket, the old record revoked). Then the same for the rules of the Docker hosts that this
   * process set. A stopped sandbox is not in the list: its start sets its rules (`applyState`). A sandbox whose rules
   * cannot change now (suspended by the platform, an error) is tried again after RENEW_RETRY_MS. At most
   * RENEW_BATCH changes for each call: each change waits for the rules to settle.
   */
  async renewEgressTickets(): Promise<{ renewed: string[]; hosts: string[] }> {
    const done = { renewed: [] as string[], hosts: [] as string[] };
    const origin = this.publicUrl ?? this.lastOrigin;
    if (!this.cloud?.requestRules || this.renewing) return done;
    this.renewing = true;
    try {
      const now = this.now().getTime();
      const before = new Date(now + EGRESS_RENEW_MS).toISOString();
      let changes = 0;
      const due = origin ? await this.store.dueSandboxRules(this.cloud.kind, before, RENEW_SCAN) : [];
      for (const { userId, sandboxId } of due) {
        if (changes >= RENEW_BATCH) break;
        const key = `${userId}/${sandboxId}`;
        if ((this.renewWait.get(key) ?? 0) > now) continue;
        const entry = await this.store.getSandbox(userId, sandboxId);
        if (!entry || this.proxyMode(entry) !== "cloud" || entry.cloud?.desired === "stopped") continue;
        const user = await this.store.getUser(userId);
        if (!user) continue;
        changes += 1;
        try {
          await this.policyToken({ kind: "user", user }, entry, origin!, NO_INPUT);
          done.renewed.push(sandboxId);
        } catch (error) {
          this.renewWait.set(key, now + RENEW_RETRY_MS);
          if (this.renewWait.size > 10_000) this.renewWait.clear();
          if (notRunning(error)) console.log(`egress tickets: the sandbox ${sandboxId} does not run; its renewal waits (its start sets its rules)`);
          else console.error(`egress tickets: the rules of the sandbox ${sandboxId} were not renewed: ${error instanceof Error ? error.message : error}`);
        }
      }
      for (const [ref, item] of [...this.hostRuleEnds]) {
        if (changes >= RENEW_BATCH) break;
        if (item.end - now > EGRESS_RENEW_MS || (this.renewWait.get(ref) ?? 0) > now) continue;
        changes += 1;
        try {
          await this.setDockerHostRules(item.owner, item.placement);
          done.hosts.push(ref);
        } catch (error) {
          if (notRunning(error) || (error instanceof SandError && error.code === "not_found")) {
            // A stopped or removed Docker host: its next start sets its rules (`dockerHostReady` finds none known).
            this.hostRuleEnds.delete(ref);
            this.hostRuleShapes.delete(ref);
          } else {
            this.renewWait.set(ref, now + RENEW_RETRY_MS);
            console.error(`egress tickets: the rules of the Docker host ${ref} were not renewed: ${error instanceof Error ? error.message : error}`);
          }
        }
      }
    } finally {
      this.renewing = false;
    }
    return done;
  }

  /**
   * Set the token rules of a cloud sandbox again with a token request of its owner (the existing mechanism: a new
   * shape of the rules gives new rules and a new token; the same shape keeps them). The relay grants call this when a
   * sandbox gets its first grant or loses its last one.
   */
  private async refreshRules(userId: string, sandboxId: string): Promise<void> {
    const entry = await this.store.getSandbox(userId, sandboxId);
    if (!entry || this.proxyMode(entry) !== "cloud") return;
    const user = await this.store.getUser(userId);
    const origin = this.publicUrl ?? this.lastOrigin;
    if (!user || !origin) throw new Error("the control plane does not know its address or the owner of the sandbox");
    await this.policyToken({ kind: "user", user }, entry, origin, NO_INPUT);
  }

  /** The live relay grant of a sandbox (docs/docker-design.md, "Authentication"), else null: then it has no relay rules. */
  private async relayGrantOf(entry: Pick<SandboxEntry, "userId" | "sandboxId">): Promise<string | null> {
    return (await this.relayGrants?.grantOf(entry.userId, entry.sandboxId)) ?? null;
  }

  /**
   * The relay rules for a grant: `end` null gives the shape (no token); else the rules with the grant token that ends
   * at `end` (src/control/relay-token.ts). No grant: none.
   */
  private async relayRulesFor(grant: string | null, end: number | null): Promise<RequestRule[]> {
    const settings = this.dockerHosts?.relaySettings;
    if (!grant || !settings?.relayToken) return [];
    return relayRules(settings, end === null ? "" : await relayGrantToken(settings.relayToken, grant, end));
  }

  async keepAlive(entry: SandboxEntry): Promise<void> {
    if (!this.cloud || !entry.cloud || entry.backend !== this.cloud.kind) return;
    // An open terminal is activity: the automatic retirement waits (retireIdle).
    await this.sessionStore?.touchSandbox(entry.userId, entry.sandboxId, this.now().getTime()).catch((error) =>
      console.error(`activity of the sandbox ${entry.sandboxId} was not saved: ${error instanceof Error ? error.message : error}`),
    );
    try {
      await this.cloud.exec(this.placementOf(entry), { argv: ["true"] });
    } catch (error) {
      console.error(`keep-alive of the sandbox ${entry.sandboxId} failed: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** Make the answer for an error of `openTerminal`. */
  errorResponse(error: unknown): Response {
    if (error instanceof HttpError) return json({ error: { code: error.code, message: error.message } }, error.status);
    if (isAbortError(error)) {
      console.warn("control plane terminal request aborted: the upstream fetch was canceled");
      return new Response(null, { status: 499 });
    }
    console.error(`control plane terminal request failed: ${error instanceof Error ? error.message : "unknown error"}`);
    return json({ error: { code: "internal", message: "the service has an internal error" } }, 500);
  }

  /**
   * An engineer gets the token of a root sandbox. A sandbox gets the token of
   * a child. A child token belongs to the same engineer, and a revoke of the
   * parent revokes it (requirement ID-5).
   *
   * For a sandbox with the credentials outside, see `policyToken`. `fresh` applies only there.
   */
  private async issueToken(caller: Caller, sandboxId: string, origin: string, input: TokenInput = NO_INPUT): Promise<TokenAnswer> {
    if (!ID_PATTERN.test(sandboxId)) throw new HttpError(400, "invalid", "the sandbox ID is not valid");
    // An egress ticket never makes a token (it does not reach "/v1"; this is the second wall).
    if (caller.kind === "sandbox" && caller.egress) throw new HttpError(403, "forbidden", "an egress ticket cannot make a token");
    if (caller.kind === "sandbox" && caller.token.sandboxId === sandboxId) {
      throw new HttpError(400, "invalid", "a sandbox cannot make a second token for itself");
    }
    const entry = await this.store.getSandbox(caller.user.id, sandboxId);
    if (caller.kind === "sandbox") {
      const own = await this.store.getSandbox(caller.user.id, caller.token.sandboxId);
      // The child token would be in the answer, thus in the sandbox. That is not possible
      // for a sandbox whose own token stays outside it. Delegation needs a later design.
      if (own && this.outside(own)) {
        throw new HttpError(
          403,
          "forbidden",
          "a sandbox with the credentials outside cannot get a token for a delegated sandbox; the token would be in the sandbox",
        );
      }
      // A sandbox gets a token only for a new delegated sandbox, never for a sandbox of the engineer.
      if (entry) throw new HttpError(403, "forbidden", "the sandbox ID belongs to a different sandbox");
    }
    if (entry && this.outside(entry)) return this.policyToken(caller, entry, origin, input);
    const token = newToken();
    await this.store.putSandboxToken({
      hash: await hashToken(token),
      userId: caller.user.id,
      sandboxId,
      parentHash: caller.kind === "sandbox" ? caller.token.hash : null,
      createdAt: this.now().toISOString(),
      revokedAt: null,
    });
    await this.audit(caller, "sandbox.token", { sandboxId });
    return { token, sandboxId };
  }

  /** The token requests that can change rules now, by sandbox. Thus two requests for one sandbox do not change its rules at the same time. */
  private readonly ruleChanges = new Map<string, Promise<TokenAnswer>>();

  /**
   * The token request of an engineer for a sandbox with the credentials outside. The token goes
   * only into the rules of the egress proxy, and the answer has the placeholder.
   *
   * The service makes a new token only when it is necessary: no valid token is in the rules of
   * the current placement, the rules must change (for example a different address of the service),
   * or the engineer asks for a fresh token. Else the rules stay, and the answer comes at once.
   */
  private policyToken(caller: Caller, entry: SandboxEntry, origin: string, input: TokenInput): Promise<TokenAnswer> {
    const key = `${entry.userId}/${entry.sandboxId}`;
    const run = (this.ruleChanges.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.policyTokenNow(caller, entry.sandboxId, origin, input));
    this.ruleChanges.set(key, run);
    void run
      .catch(() => undefined)
      .finally(() => {
        if (this.ruleChanges.get(key) === run) this.ruleChanges.delete(key);
      });
    return run;
  }

  private async policyTokenNow(caller: Caller, sandboxId: string, origin: string, input: TokenInput): Promise<TokenAnswer> {
    const { fresh } = input;
    // Read the record again: the request before this one can have changed the rules.
    const entry = await this.store.getSandbox(caller.user.id, sandboxId);
    const mode = entry ? this.proxyMode(entry) : null;
    if (!entry || !mode) throw new HttpError(409, "conflict", "the sandbox changed during the request; run the command again");
    if (mode === "local") return this.localToken(caller, entry, origin, input);
    const placement = this.placementOf(entry);
    const identity = entry.identity !== null;
    // The relay grant while the sandbox has a live one (src/control/relay-grants.ts): the relay rules with its token.
    const grant = await this.relayGrantOf(entry);
    // The feeds of the sandbox (docs/package-feeds.md): their routes, and their hosts in the egress of the modes "deny"
    // and "allow-list".
    const { feeds } = await this.feedsOf(entry);
    const allowHosts = feedEgressHosts(feeds);
    // The rules with no token. If the address of the service, the identity or the rule table changes, the value changes.
    const shape = await hashToken(JSON.stringify(ruleShape(this.requestRules(origin, "", identity, await this.relayRulesFor(grant, null), feeds), allowHosts)));
    const old = entry.rules ?? null;
    const now = this.now().getTime();
    const same = !fresh && old && old.ref === placement.ref && old.generation === placement.generation && old.shape === shape;
    // The rules stay while their egress ticket has more than EGRESS_RENEW_MS left. Rules of 0.31 and before (the sandbox
    // token itself, no end time) are set again: then the token in the old policy stops (src/control/egress-ticket.ts).
    if (same && old.expiresAt && Date.parse(old.expiresAt) - now > EGRESS_RENEW_MS) {
      const record = await this.store.getSandboxToken(old.hash);
      if (record && !record.revokedAt) {
        await this.audit(caller, "sandbox.token", { sandboxId, outside: true, rules: "kept" });
        return { token: OUTSIDE_TOKEN, sandboxId, credentialsOutside: true, rules: "kept" };
      }
    }
    // Why the rules change, for the audit: a renewal of the ticket, the move from a policy with the sandbox token, or a change.
    const reason = same ? (old.expiresAt ? "renew" : "upgrade") : null;

    // A fresh token: the old token and all its child tokens stop now (see freshRevoke).
    const dropped = fresh ? await this.freshRevoke(caller, sandboxId) : 0;
    // The record of the sandbox caller. Its secret goes nowhere: the rules hold an egress ticket for the record.
    const hash = await hashToken(newToken());
    await this.store.putSandboxToken({ hash, userId: caller.user.id, sandboxId, parentHash: null, createdAt: this.now().toISOString(), revokedAt: null });
    const end = now + EGRESS_TICKET_MS;
    const ticket = await sealEgressTicket(this.sealer, { u: caller.user.id, s: sandboxId, r: placement.ref, g: placement.generation, h: shape, t: hash, x: end });
    // The backend puts the rules into effect before setRules returns: from then the egress sends the new ticket, also
    // in the middle of a turn. Record it as pending first, else the control plane refuses it until the record below.
    // The pending ticket holds for the wait of setRules at most; the old rules (and their ticket) stay as they are.
    if (old && old.ref === placement.ref && old.generation === placement.generation) {
      await this.store.setSandboxRules(caller.user.id, sandboxId, {
        ...old, pending: { hash, shape, until: new Date(now + EGRESS_PENDING_MS).toISOString() },
      });
    }
    try {
      // The call returns after the backend waited for the rules to take effect.
      await this.cloud!.requestRules!.setRules(placement, this.requestRules(origin, ticket, identity, await this.relayRulesFor(grant, end), feeds), allowHosts);
    } catch (error) {
      // The ticket is in no rules for sure: its record must not stay valid, and the record of the rules goes back.
      await this.store.replaceSandboxToken(hash, null, this.now().toISOString()).catch(() => 0);
      if (old) await this.store.setSandboxRules(caller.user.id, sandboxId, old).catch(() => undefined);
      throw error;
    }
    // The policy can still send the ticket of the rules before for a while ("The swap", src/control/egress-ticket.ts):
    // it holds for EGRESS_GRACE_MS from now as the caller of the new record, and then gets `401 egress_ticket_replaced`.
    // Only a ticket (not the sandbox token of the rules of 0.31), only on the same placement and generation, never after
    // a fresh token. The newest EGRESS_REPLACED_MAX stay.
    const replaced = !fresh && old?.expiresAt && old.ref === placement.ref && old.generation === placement.generation
      ? [{ hash: old.hash, shape: old.shape, until: new Date(this.now().getTime() + EGRESS_GRACE_MS).toISOString() }, ...(old.replaced ?? [])].slice(0, EGRESS_REPLACED_MAX)
      : [];
    await this.store.setSandboxRules(caller.user.id, sandboxId, {
      hash, ref: placement.ref, generation: placement.generation, shape, expiresAt: new Date(end).toISOString(), ...(replaced.length ? { replaced } : {}),
    });
    this.renewWait.delete(`${caller.user.id}/${sandboxId}`);
    // Now the new rules apply, thus the old record (and the token of the old rules) can stop; a replaced ticket above is
    // the caller of the new record. Its child tokens move to the new record: the delegated sandboxes keep their access,
    // and a revoke of the sandbox still revokes them.
    const revoked = dropped + (old && !fresh ? await this.store.replaceSandboxToken(old.hash, hash, this.now().toISOString()) : 0);
    await this.audit(caller, "sandbox.token", { sandboxId, outside: true, rules: "set", ...(fresh ? { fresh } : {}), ...(reason ? { reason } : {}), revoked });
    return { token: OUTSIDE_TOKEN, sandboxId, credentialsOutside: true, rules: "set" };
  }

  /**
   * The token request for a sandbox whose proxy runs on the computer of the engineer. The CLI
   * of the engineer puts the rules in the proxy: thus the answer has the real token, and the
   * CLI does not write it into the sandbox. The CLI sends the hash of the token that the proxy
   * has now. If that token is valid and the rules do not change, the token stays.
   *
   * A CLI of version 0.4 does not know the local proxy. It would write the token into the
   * sandbox, thus it gets no token.
   */
  private async localToken(caller: Caller, entry: SandboxEntry, origin: string, input: TokenInput): Promise<TokenAnswer> {
    const sandboxId = entry.sandboxId;
    if (input.proxy !== "local") {
      throw new HttpError(
        409,
        "conflict",
        "the credentials of this sandbox stay outside it, in a proxy on your computer; this needs sand 0.5.0 or later. Run: sand update",
      );
    }
    const identity = entry.identity !== null;
    const { feeds } = await this.feedsOf(entry);
    const allowHosts = feedEgressHosts(feeds);
    const shape = await hashToken(JSON.stringify(ruleShape(this.requestRules(origin, "", identity, [], feeds), allowHosts)));
    const old = entry.rules ?? null;
    if (!input.fresh && old && old.ref === LOCAL_RULES_REF && old.shape === shape && input.held === old.hash) {
      const record = await this.store.getSandboxToken(old.hash);
      if (record && !record.revokedAt) {
        await this.audit(caller, "sandbox.token", { sandboxId, outside: "local", rules: "kept" });
        return { token: OUTSIDE_TOKEN, sandboxId, credentialsOutside: true, rules: "kept" };
      }
    }
    const dropped = input.fresh ? await this.freshRevoke(caller, sandboxId) : 0;
    const token = newToken();
    const hash = await hashToken(token);
    await this.store.putSandboxToken({ hash, userId: caller.user.id, sandboxId, parentHash: null, createdAt: this.now().toISOString(), revokedAt: null });
    await this.store.setSandboxRules(caller.user.id, sandboxId, { hash, ref: LOCAL_RULES_REF, generation: 0, shape });
    // The old token is in no proxy that the sandbox uses now. Its child tokens move to the new token.
    const revoked = dropped + (old && !input.fresh ? await this.store.replaceSandboxToken(old.hash, hash, this.now().toISOString()) : 0);
    await this.audit(caller, "sandbox.token", { sandboxId, outside: "local", rules: "set", ...(input.fresh ? { fresh: true } : {}), revoked });
    return {
      token,
      sandboxId,
      credentialsOutside: true,
      rules: "local",
      requestRules: this.requestRules(origin, token, identity, [], feeds),
      forwardHeaders: { ...LOCAL_FORWARD_HEADERS },
      ...(allowHosts.length ? { allowHosts } : {}),
    };
  }

  /** The record for an answer, with the value of `credentialsOutside` that applies now. The rules record stays in the service. */
  private view(entry: SandboxEntry & { exact?: CloudState }): Omit<SandboxEntry, "state"> & { state: CloudState; credentialsProxy: ProxyMode | null; maxContextWindow: number | null } {
    // The answer gives the exact state (`CloudState`); the stored state stays inside the control plane.
    const { rules: _rules, exact, ...rest } = entry;
    const mode = this.proxyMode(entry);
    // The kept spec (with the sealed environment) is for the control plane only.
    const cloud = entry.cloud ? (({ spec: _spec, ...place }) => place)(entry.cloud) : undefined;
    return {
      ...rest, ...(cloud ? { cloud } : {}), via: entry.via ?? null, credentialsOutside: mode !== null, credentialsProxy: mode,
      state: exact ?? this.exactState(entry, undefined),
      ...this.mcpAccess(entry),
      maxContextWindow: this.maxContextWindow,
    };
  }

  /**
   * The MCP part of a sandbox for the CLI (docs/mcp.md): the relays whose MCP server every such sandbox gets
   * (`mcpRelays`), the gateways that it can reach (`mcpGateways`), and the admin catalog (`mcpCatalog`).
   */
  private mcpAccess(entry: SandboxEntry): { mcpRelays: string[]; mcpGateways: string[]; mcpCatalog: Record<string, McpEntry> } {
    const hostRelay = this.hostRelayOf(entry);
    return {
      mcpRelays: this.mcpRelaysOf(entry),
      // An agent host's own relay (R-12) is reachable, but only a session that names it in `mcp.servers` gets it.
      mcpGateways: this.proxyMode(entry) ? [...this.gateways.keys(), ...(hostRelay ? [hostRelay] : [])] : [],
      mcpCatalog: this.mcpCatalog,
    };
  }

  /**
   * Where the egress proxy of a sandbox with the credentials outside is:
   * - "cloud": the proxy of the cloud backend, for a placement of the control plane.
   * - "local": a proxy on the computer of the engineer, for a local placement.
   * Null: the sandbox holds its token.
   */
  /** The service name of the relay MCP server for a sandbox that a service with `relay.mcp` made (the relay checks the rest). */
  private mcpRelayOf(entry: SandboxEntry): string | null {
    if (!entry.via || !this.proxyMode(entry)) return null;
    const service = this.services.get(entry.via.toLowerCase());
    return service?.relay?.mcp === true && service.relay.platform !== true && !service.agentHost ? service.name : null;
  }

  /**
   * The relay of the agent host of a sandbox (R-12, docs/agent-host.md section 14): an MCP server that a session of the
   * host names in `mcp.servers` (`{ "gateway": "<host name>" }`). Not written to every sandbox of the host: the host
   * decides for each session (a typed run gets its output tools; a conversation does not). Null: no such relay.
   */
  private hostRelayOf(entry: SandboxEntry): string | null {
    if (!entry.via || !this.proxyMode(entry)) return null;
    const service = this.services.get(entry.via.toLowerCase());
    return service?.agentHost && service.relay?.mcp === true ? service.name : null;
  }

  /** The names of the relay MCP servers of a sandbox: its own service (`mcpRelayOf`), then every platform relay with `mcp`. */
  private mcpRelaysOf(entry: SandboxEntry): string[] {
    if (!this.proxyMode(entry)) return [];
    const own = this.mcpRelayOf(entry);
    const platform = this.platformRelays().filter((service) => service.relay!.mcp === true).map((service) => service.name);
    return [...(own ? [own] : []), ...platform];
  }

  /** The services with a platform relay (docs/service-callers.md, "Platform relay"). */
  private platformRelays(): ServiceApp[] {
    return [...this.services.values()].filter((service) => service.relay?.platform === true);
  }

  private proxyMode(entry: Pick<SandboxEntry, "backend" | "cloud" | "credentialsOutside">): ProxyMode | null {
    if (!entry.credentialsOutside) return null;
    if (this.isCloud(entry)) return this.cloud?.requestRules !== undefined ? "cloud" : null;
    // A record of the cloud backend with no placement.
    if (this.cloud && entry.backend === this.cloud.kind) return null;
    return "local";
  }

  /** True: the sandbox holds no token, and an egress proxy adds it. */
  private outside(entry: Pick<SandboxEntry, "backend" | "cloud" | "credentialsOutside">): boolean {
    return this.proxyMode(entry) !== null;
  }

  /**
   * A fresh token (`sand agent <name> --new-token`): the engineer thinks that the token is known.
   * Then the old token and all its child tokens stop, also the tokens of delegated sandboxes:
   * a program that had the old token could have made them. The new token comes after this.
   */
  private async freshRevoke(caller: Caller, sandboxId: string): Promise<number> {
    return this.store.revokeSandbox(caller.user.id, sandboxId, this.now().toISOString());
  }

  /**
   * A sandbox with the credentials outside uses only the gateway, the Git proxy and the identity
   * endpoint. On "/v1" it can only ask who it is (GET /v1/me). This is a second wall behind the
   * path limits of the rules: if a request gets the token on a different path, it gets no more here.
   */
  private async limitOutside(caller: Caller, method: string, area: string | undefined, id: string | undefined): Promise<void> {
    if (caller.kind !== "sandbox") return;
    if (area === "me" && !id && method === "GET") return;
    // A sandbox of an agent owner (docs/agent-host.md): no token, terminal, exec, file or other path of a person.
    // It can report its own record only.
    if (isAgentOwner(caller.user.id) && !(area === "sandboxes" && id === caller.token.sandboxId && method === "PUT")) {
      throw new HttpError(403, "forbidden", "a sandbox of an agent owner cannot use this path");
    }
    const own = await this.store.getSandbox(caller.user.id, caller.token.sandboxId);
    if (!own || !this.outside(own)) return;
    throw new HttpError(
      403,
      "forbidden",
      area === "sandboxes" && id
        ? "a sandbox with the credentials outside cannot get a token for a delegated sandbox; the token would be in the sandbox"
        : "a sandbox with the credentials outside can use only the gateway, the Git proxy and the identity endpoint",
    );
  }


  /**
   * The rules for the egress proxy of a sandbox with the credentials outside. A request to this
   * service gets the sandbox token only on the paths that the sandbox needs:
   * - "/gateway/*" (the model gateway), "/git/*" (the Git proxy), "/bridge/*" (the chat bridge) and "/relay/*" (the
   *   service relay; it checks the `via` of the sandbox): as the bearer token. With Docker hosts, also "/docker/*" (the
   *   Docker tunnel, docs/docker-design.md, section 4).
   * - GET "/identity/token" (the identity endpoint): as the identity header.
   * The other paths of the service (for example "/v1") get no token from the proxy.
   * With an agent identity, a request to an Azure API host goes to the forward path, with the sandbox token.
   *
   * `token`: what the rules add: in the rules of the cloud backend the egress ticket (src/control/egress-ticket.ts),
   * never the sandbox token; in the rules of a local proxy the sandbox token. Empty: the shape.
   *
   * `relay`: the fixed relay rules of a sandbox with a live relay grant (they hold the relay grant token, not the
   * sandbox token; docs/docker-design.md, "The fixed egress rules").
   *
   * The address of the service must be "https:": the token must not cross the network in clear text.
   */
  private requestRules(origin: string, token: string, identity: boolean, relay: RequestRule[] = [], feeds: EffectiveFeed[] = []): RequestRule[] {
    const control = new URL(origin);
    if (control.protocol !== "https:" && !this.plainRules) {
      throw new HttpError(
        409,
        "conflict",
        `the credentials stay outside the sandbox only with an https address of the control plane, not "${control.origin}"`,
      );
    }
    const scheme = control.protocol === "http:" ? "http" : "https";
    const bearer = { authorization: `Bearer ${token}` };
    const at = { host: control.hostname, scheme, ...(control.port ? { port: Number(control.port) } : {}) } as const;
    const rules: RequestRule[] = [
      { ...at, path: "/gateway/*", headers: bearer },
      { ...at, path: "/git/*", headers: bearer },
      { ...at, path: "/bridge/*", headers: bearer },
      { ...at, path: "/identity/token", methods: ["GET"], headers: { "x-identity-header": token } },
      { ...at, path: "/relay/*", headers: bearer },
    ];
    // The Docker tunnel (a WebSocket; the rule also adds the header on the upgrade request).
    if (this.dockerHosts) rules.push({ ...at, path: "/docker/*", headers: bearer });
    if (identity) {
      for (const host of Object.keys(FORWARD_HOSTS)) {
        rules.push({ host, headers: bearer, forward: { host: control.host, scheme, path: "/azure/forward" } });
      }
    }
    rules.push(...relay);
    // The feed routes (docs/package-feeds.md, section 4.1): the real host and path prefix of each feed with a credential,
    // every method, to /feeds/forward. The control plane forwards GET and HEAD and answers the other methods itself. A
    // feed of the catalog that the sandbox does not get has the same route, and the control plane refuses it: the client
    // never gets the uncredentialed answer of the feed service.
    rules.push(...this.feedRules(control, bearer, feeds, "/feeds/forward"));
    return rules;
  }

  /**
   * The feed rules of an effective set (docs/package-feeds.md, section 4.1): a route for each prefix of each feed with a
   * credential, and a refusal route for each prefix of each other feed with a credential in the catalog. The same set
   * goes to the agent sandbox (`/feeds/forward`) and to its Docker host (DOCKER_HOST_FEED_PATH).
   */
  private feedRules(control: URL, headers: Record<string, string>, feeds: EffectiveFeed[], path: string): RequestRule[] {
    const scheme = control.protocol === "http:" ? "http" : "https";
    return [...feedRoutes(feeds), ...feedRefusalRoutes(this.feeds, feeds)].map((route) => ({ host: route.host, path: route.path, headers, forward: { host: control.host, scheme, path } }));
  }

  /**
   * The rules of a Docker host (docs/package-feeds.md, "The Docker host"): the relay rules while it has a live relay
   * grant, and the feed rules of its agent sandbox, with a sealed ticket in place of the sandbox token (`ticket` empty:
   * the shape). The same feeds, refusal routes and allow hosts as the agent sandbox: no more access than the agent has.
   * Only for the current Docker host of a sandbox whose rules the control plane sets.
   */
  private async dockerHostRules(entry: SandboxEntry | null, ref: string, relay: RequestRule[], ticket: string): Promise<{ rules: RequestRule[]; allowHosts: string[]; feeds: number }> {
    const origin = this.publicUrl ?? this.lastOrigin;
    if (!entry || entry.cloud?.dockerHost?.ref !== ref || this.proxyMode(entry) !== "cloud" || !origin) return { rules: relay, allowHosts: [], feeds: 0 };
    const control = new URL(origin);
    if (control.protocol !== "https:" && !this.plainRules) return { rules: relay, allowHosts: [], feeds: 0 };
    const { feeds } = await this.feedsOf(entry);
    const routes = this.feedRules(control, { authorization: `Bearer ${ticket}` }, feeds, DOCKER_HOST_FEED_PATH);
    return { rules: [...relay, ...routes], allowHosts: feedEgressHosts(feeds), feeds: routes.length };
  }

  /**
   * Set the rules of a Docker host (one change at a time for each Docker host). `grant`: the relay grant whose token the
   * relay rules hold (null: no relay rule); not there: read from the live grants. `ifChanged`: only if the shape differs
   * from the rules that this process set, or their tokens end within EGRESS_RENEW_MS (a Docker host with no rule wanted
   * and none known is left as it is). The answer: whether the rules were set, and the number of feed rules.
   *
   * The feed ticket and the relay grant token of the rules end after EGRESS_TICKET_MS; `renewEgressTickets` sets the
   * rules again before.
   */
  private setDockerHostRules(owner: { userId: string; sandboxId: string }, placement: Placement, options: { grant?: string | null; ifChanged?: boolean } = {}): Promise<{ set: boolean; feeds: number }> {
    const ref = placement.ref;
    const run = (this.hostRuleChanges.get(ref) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const entry = await this.store.getSandbox(owner.userId, owner.sandboxId);
        const grant = options.grant !== undefined ? options.grant : ((await this.relayGrants?.hostGrant(owner.userId, owner.sandboxId, ref)) ?? null);
        const blank = await this.dockerHostRules(entry, ref, await this.relayRulesFor(grant, null), "");
        const shape = await hashToken(JSON.stringify(ruleShape(blank.rules, blank.allowHosts)));
        const now = this.now().getTime();
        if (options.ifChanged) {
          const known = this.hostRuleShapes.get(ref);
          const ends = this.hostRuleEnds.get(ref)?.end;
          if (known === shape && (ends === undefined || ends - now > EGRESS_RENEW_MS)) return { set: false, feeds: blank.feeds };
          if (known === undefined && blank.rules.length === 0 && blank.allowHosts.length === 0) {
            this.hostRuleShapes.set(ref, shape);
            return { set: false, feeds: 0 };
          }
        }
        const end = now + EGRESS_TICKET_MS;
        const ticket = blank.feeds > 0 ? await this.sealer.seal(JSON.stringify({ u: owner.userId, s: owner.sandboxId, r: ref, x: end }), DOCKER_HOST_TICKET) : "";
        const { rules, allowHosts, feeds } = await this.dockerHostRules(entry, ref, await this.relayRulesFor(grant, end), ticket);
        try {
          await this.cloud!.requestRules!.setRules(placement, rules, allowHosts);
        } catch (error) {
          this.hostRuleShapes.delete(ref);
          throw error;
        }
        this.hostRuleShapes.set(ref, shape);
        // Rules with a token end; rules with none (no grant, no feed) need no renewal.
        if (feeds > 0 || grant) this.hostRuleEnds.set(ref, { end, owner, placement });
        else this.hostRuleEnds.delete(ref);
        return { set: true, feeds };
      });
    this.hostRuleChanges.set(ref, run);
    void run.catch(() => undefined).finally(() => {
      if (this.hostRuleChanges.get(ref) === run) this.hostRuleChanges.delete(ref);
    });
    return run;
  }

  /**
   * The hook of the Docker hosts (DockerHostManager.onReady): a Docker host was made, started or found running. Set
   * its rules if they changed (a new Docker host, new feeds of the sandbox, a restart of the service, a Docker host of
   * a version before these rules). After new feed rules, the agent sandbox trusts the authority of the Docker host
   * (`syncHostCa`).
   */
  private async dockerHostReady(entry: SandboxEntry, placement: Placement): Promise<void> {
    const result = await this.setDockerHostRules({ userId: entry.userId, sandboxId: entry.sandboxId }, placement, { ifChanged: true });
    if (!result.set) return;
    console.log(`docker hosts: the Docker host of the sandbox ${entry.sandboxId} has the rules of its sandbox (${result.feeds} feed rules)`);
    if (result.feeds > 0) await this.syncHostCa(entry, placement);
  }

  /**
   * The authority of the egress proxy of the Docker host (the platform authority, PLATFORM_CA of src/docker-host/dial.ts)
   * must be in the CA list of the agent sandbox, which a build gets as the `sand-ca` secret (docs/docker-design.md).
   * The log line says "same" when the agent sandbox has it already. Never fatal.
   */
  private async syncHostCa(entry: SandboxEntry, placement: Placement): Promise<void> {
    if (!entry.cloud) return;
    try {
      const read = await this.cloud!.exec(placement, { argv: ["sh", "-c", `cat ${PLATFORM_CA} 2>/dev/null || true`, "sand-host-ca-read"], timeoutMs: 30_000 });
      const pem = read.exitCode === 0 ? new TextDecoder().decode(read.stdout).trim() : "";
      if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
        console.log(`docker hosts: the Docker host of the sandbox ${entry.sandboxId} has no platform authority (${PLATFORM_CA}); nothing to trust`);
        return;
      }
      const result = await this.cloud!.exec(this.placementOf(entry), { argv: ["sh", "-c", HOST_CA_SCRIPT, "sand-host-ca"], env: { SAND_HOST_CA: pem }, timeoutMs: 30_000 });
      const answer = new TextDecoder().decode(result.stdout).trim().split(/\r?\n/).pop() ?? "";
      console.log(`docker hosts: the authority of the Docker host of the sandbox ${entry.sandboxId}: ${answer || `exit code ${result.exitCode}`} (same: the sandbox trusts it already; added: now it does)`);
    } catch (error) {
      console.error(`docker hosts: the authority of the Docker host of the sandbox ${entry.sandboxId} was not checked: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** A feed selection of a request: checked, and each name must be in the catalog. Not there: undefined. */
  private feedSelection(value: unknown): FeedSelection | undefined {
    if (value === undefined || value === null) return undefined;
    const problem = feedSelectionProblem(value);
    if (problem) throw new HttpError(400, "invalid", problem);
    const selection = value as FeedSelection;
    const unknown = unknownFeeds(this.feeds, selection);
    if (unknown.length > 0) {
      const names = [...this.feeds.keys()];
      throw new HttpError(400, "invalid", `no feed ${unknown.map((name) => `"${name}"`).join(", ")} in the catalog of this deployment${names.length ? ` (feeds: ${names.join(", ")})` : " (it has no feeds)"}`);
    }
    return { names: [...selection.names], defaults: selection.defaults };
  }

  /**
   * The effective feed set of a sandbox (docs/package-feeds.md, section 5.2): the catalog, the identity of an agent
   * sandbox, the selection of the record, the policy of the session.
   */
  private async feedsOf(entry: SandboxEntry): Promise<{ feeds: EffectiveFeed[]; leftOut: SandboxFeeds["leftOut"]; policy: string[] | null }> {
    if (this.feeds.size === 0) return { feeds: [], leftOut: [], policy: null };
    const policy = (await this.sessionStore?.sandboxPolicy(entry.userId, entry.sandboxId))?.feeds ?? null;
    const identity = isAgentOwner(entry.userId) && entry.identity
      ? this.agents?.settings.identities.find((item) => item.name === entry.identity)
      : undefined;
    const agent = isAgentOwner(entry.userId) ? { identity: entry.identity ?? entry.userId, ...(identity?.feeds ? { feeds: identity.feeds } : {}) } : null;
    const { feeds, leftOut } = effectiveFeeds(this.feeds, entry.feeds, { agent, cloud: this.isCloud(entry) }, policy, (credential) => this.feedUnserved(entry, credential));
    return { feeds, leftOut, policy };
  }

  /** Why the control plane cannot serve a feed credential for this sandbox, or null (docs/package-feeds.md, section 6). */
  private feedUnserved(entry: SandboxEntry, credential: Exclude<FeedCredentialUse, { owner: "public" }>): string | null {
    // The route is an egress rule: only a sandbox with the credentials outside has one.
    if (!this.outside(entry)) return "the credentials of this sandbox are inside it, so it has no feed route (a control plane at an https address keeps them outside)";
    if (credential.owner === "person" && credential.source === "azure-devops") {
      return this.adoHost() ? null : "this control plane has no Azure DevOps login (SAND_AZURE_DEVOPS_ORGS)";
    }
    if (credential.source === "managedIdentity" || credential.source === "secret") {
      return this.feedTokens ? null : `this control plane has no managed identity or Key Vault for the credential ${credential.owner} ${credential.source} (a cloud deployment has them)`;
    }
    return `the credential ${credential.owner} ${credential.source} is not served yet`;
  }

  /** The Git host of Azure DevOps: its login is the person's credential of an Azure Artifacts feed. */
  private adoHost(): GitHost | undefined {
    return [...this.gitHosts.values()].find((host) => host.name === "azure-devops");
  }

  /** `GET /v1/sandboxes/<id>/feeds`. */
  private async sandboxFeeds(entry: SandboxEntry): Promise<SandboxFeeds> {
    const { feeds, leftOut, policy } = await this.feedsOf(entry);
    return { selection: entry.feeds ?? { names: [], defaults: true }, feeds: feedViews(feeds), leftOut, policy };
  }

  /** Write a row of the activity timeline of a sandbox (docs/research/notes-sandbox-activity-timeline.md). */
  private activityWriter(userId: string, sandboxId: string): ActivityWriter {
    return async (type, data) => {
      await this.store.addActivity({ userId, sandboxId, at: this.now().toISOString(), type, data });
    };
  }

  /** The steps of one start of a sandbox, with one run ID. */
  private activityRun(userId: string, sandboxId: string, kind: RunKind): ActivityRun {
    return new ActivityRun(this.activityWriter(userId, sandboxId), kind, () => this.now());
  }

  /** A `sandbox.lifecycle` row next to an audit row. A failed write does not stop the action. */
  private async lifecycle(caller: Caller, userId: string, sandboxId: string, action: LifecycleAction, extra: { automatic?: boolean; message?: string } = {}): Promise<void> {
    const actor = extra.automatic ? "control" : this.actorOf(caller);
    await lifecycleRow(this.activityWriter(userId, sandboxId), action, actor, extra);
  }

  private actorOf(caller: Caller): string {
    if (caller.kind === "sandbox") return `sandbox:${caller.token.sandboxId}`;
    if (caller.kind === "user" && caller.computer) return `computer:${caller.computer.id}`;
    // An agent host: the actor that the host named, else the agent owner (docs/agent-host.md). For a person (R-7): the
    // actor that the host named, else the person.
    if (caller.kind === "service" && caller.host) return caller.host.actor ?? caller.user.id;
    if (caller.kind === "service" && caller.carrier) return caller.carrier.actor;
    return isAgentOwner(caller.user.id) ? caller.user.id : `user:${caller.user.id}`;
  }

  private async audit(caller: Caller, action: string, detail: Record<string, unknown>): Promise<void> {
    const facts = caller.kind === "service" ? (caller.host ?? caller.carrier) : undefined;
    await this.store.audit({
      at: this.now().toISOString(),
      actor: this.actorOf(caller),
      action,
      // An agent host: the owner is the agent or the person (R-7), the actor is who acted (docs/agent-host.md).
      detail: caller.kind === "service" && facts
        ? { ...detail, owner: isAgentOwner(caller.user.id) ? caller.user.id : `user:${caller.user.id}`, ...(facts.actorName ? { actorName: facts.actorName } : {}) }
        : detail,
      // A service acted for the user (docs/service-callers.md): its app ID next to the user. An agent host call with
      // `x-via`: the chain, the origin first and the host last (docs/agent-host.md, section 15).
      ...(caller.kind === "service" ? { via: caller.chain ? caller.chain.join(",") : caller.service.appId } : {}),
    });
  }
}

/** The actor headers of an agent host call (docs/agent-host.md, section 5). Malformed: 400. */
function hostActor(request: Request): { actor: string | null; actorName: string | null } {
  const rawActor = request.headers.get(ACTOR_HEADER);
  const actor = rawActor === null ? null : parseActor(rawActor);
  if (rawActor !== null && !actor) throw new HttpError(400, "invalid", `the header ${ACTOR_HEADER} must be "user:<object ID>" or "agent:<id>"`);
  const actorName = request.headers.get(ACTOR_NAME_HEADER);
  if (actorName !== null && (actorName.length > 200 || /[\x00-\x1f\x7f]/.test(actorName))) {
    throw new HttpError(400, "invalid", `the header ${ACTOR_NAME_HEADER} must be at most 200 characters, with no control character`);
  }
  return { actor, actorName: actorName?.trim() || null };
}

/**
 * The chain of an agent host call (platform ADR 0015, decision 2; docs/agent-host.md, section 15): the services of
 * `x-via`, then the host (not twice when the host already is last). Null: no `x-via`. Malformed: 400.
 */
function hostChain(request: Request, host: ServiceApp): string[] | null {
  const raw = request.headers.get(VIA_HEADER);
  if (raw === null) return null;
  const via = parseVia(raw);
  if (via === null) {
    throw new HttpError(400, "invalid", `the header ${VIA_HEADER} must be at most 8 comma-separated service principals "service:<app ID>", the origin first`);
  }
  if (via.length === 0) return null;
  const self = `${SERVICE_PRINCIPAL_PREFIX}${host.appId}`;
  return via.at(-1) === self ? via : [...via, self];
}

/**
 * The request has the placeholder, not the sandbox token. Thus the egress proxy did not
 * add the token: the rules are not there, or the request did not go through the proxy.
 */
function outsideError(): HttpError {
  return new HttpError(
    401,
    "unauthenticated",
    'the request did not get the sandbox token from the egress proxy; run "sand agent <name> --new-token" on your computer to set the rules again',
  );
}

/** True: the settings permit this identity to the engineer. */
function canUse(identity: AgentIdentity, user: User): boolean {
  return identity.users.some((id) => id === "*" || id.toLowerCase() === user.id.toLowerCase());
}

const tooLarge = () => new HttpError(413, "too_large", "the Git request is larger than 64 MB; push fewer commits at one time");

/** The header of each answer of the Git proxy: the ID of the request, as in the audit record `git.failed`. */
const GIT_REQUEST_ID_HEADER = "x-sand-request-id";

/**
 * The outcome of a refresh of a login. refreshed: a new token. failed: the provider did not answer; the old token
 * stays, and the next try is later. expired: the login must be done again. skipped: no refresh was due any more.
 */
type RefreshOutcome = "refreshed" | "failed" | "expired" | "skipped";

/** What a Git request did up to now: the facts of the record `git.failed`. */
interface GitTrace {
  requestId: string;
  /** route, auth, policy, credential, body, parse, guard, upstream. */
  stage: string;
  caller?: Caller;
  host?: string;
  repository?: string;
  operation?: string;
  write?: boolean;
  /** login, installation or managed-identity. */
  credential?: string;
  /** The refresh of the login in this request: not_due, no_login, or a RefreshOutcome. */
  refresh?: string;
  /** Seconds until the access token of the login ends, when the request used it (below 0: it ended). */
  loginExpiresIn?: number;
  upstream?: { status: number; code?: string; ids: Record<string, string> };
  commands?: { updates: RefUpdate[]; capabilities: string[] };
}

/** The detail of `git.failed`. No token, no header and no body: only facts (docs/git.md, "Failed Git requests"). */
function gitFailureDetail(caller: Caller, trace: GitTrace, error: HttpError): Record<string, unknown> {
  return {
    requestId: trace.requestId,
    stage: trace.stage,
    reason: error.code,
    status: error.status,
    userId: caller.user.id,
    ...(caller.kind === "sandbox" ? { sandboxId: caller.token.sandboxId } : {}),
    ...(trace.host ? { host: trace.host } : {}),
    ...(trace.repository ? { repository: trace.repository } : {}),
    ...(trace.operation ? { operation: trace.operation } : {}),
    ...(trace.write !== undefined ? { access: trace.write ? "write" : "read" } : {}),
    ...(trace.commands ? { refs: trace.commands.updates.map((update) => update.ref) } : {}),
    ...(trace.credential ? { credential: trace.credential } : {}),
    ...(trace.refresh ? { refresh: trace.refresh } : {}),
    ...(trace.loginExpiresIn !== undefined ? { loginExpiresIn: trace.loginExpiresIn } : {}),
    ...(trace.upstream ? { upstream: trace.upstream } : {}),
  };
}

function isTextMap(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string");
}

/**
 * The filters of `GET /v1/sandboxes` (0.20.0): `?name=` (the exact name) and `?label=k=v` (repeatable, all must
 * match). A bad filter is a 400.
 */
function sandboxFilter(url: URL): (entry: SandboxEntry) => boolean {
  let labels: Record<string, string>;
  try {
    labels = parseLabelFilter(url.searchParams.getAll("label"));
  } catch (error) {
    throw new HttpError(400, "invalid", (error as Error).message);
  }
  const name = url.searchParams.get("name");
  return (entry) => (name === null || name === "" || entry.name === name) && matchesLabels(entry.labels, labels);
}

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await request.json();
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // The error below covers this case.
  }
  throw new HttpError(400, "invalid", "the body must be a JSON object");
}

/** An audience or resource, compared: lower case, no `/.default`, no slash at the end. */
function normalAudience(value: string): string {
  return value.trim().toLowerCase().replace(/\/\.default$/, "").replace(/\/+$/, "");
}

/** The `aud` of a JWT, not verified (only to refuse a token for sand's own API). Null: not a JWT. */
function tokenAudience(token: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { aud?: unknown };
    return typeof payload.aud === "string" ? payload.aud : null;
  } catch {
    return null;
  }
}

/** The seal context of the personal key of a gateway: it does not open for a different person or gateway. */
function gatewayKeyContext(userId: string, gateway: string): string {
  return `gateway-key/${userId}/${gateway}`;
}

/** The body of a relayed POST, at most RELAY_BODY_LIMIT. */
async function relayBody(request: Request): Promise<ArrayBuffer> {
  const tooLarge = () => new HttpError(413, "too_large", "the request body is larger than 1 MiB");
  if (Number(request.headers.get("content-length") ?? 0) > RELAY_BODY_LIMIT) throw tooLarge();
  const body = await request.arrayBuffer();
  if (body.byteLength > RELAY_BODY_LIMIT) throw tooLarge();
  return body;
}

/** The seal context of the kept environment of a sandbox: a sealed value does not open for a different sandbox. */
function envContext(userId: string, sandboxId: string): string {
  return `sandbox-env/${userId}/${sandboxId}`;
}
