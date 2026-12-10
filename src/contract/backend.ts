import type {
  BackendKind,
  EgressPolicy,
  ExecRequest,
  ExecResult,
  Placement,
  SandboxId,
  SandboxSpec,
} from "./types.ts";

/**
 * The interface that each compute backend implements.
 *
 * The conformance suite in test/conformance.ts defines the behavior.
 * A backend is correct only if the suite passes.
 */
export interface Backend {
  readonly kind: BackendKind;
  readonly capabilities: BackendCapabilities;

  /** Create the placement and start it. /workspace and /state must exist. */
  create(request: CreateRequest): Promise<Placement>;

  /** Run a command to completion. The placement must be in the "running" state. */
  exec(placement: Placement, request: ExecRequest): Promise<ExecResult>;

  putFile(placement: Placement, path: string, data: Uint8Array, mode?: number): Promise<void>;
  getFile(placement: Placement, path: string): Promise<Uint8Array>;

  /** Stop the processes. Keep /workspace and /state. */
  stop(placement: Placement): Promise<void>;
  start(placement: Placement): Promise<void>;

  /** Freeze the machine with its memory. Only if capabilities.suspend is true. */
  suspend(placement: Placement): Promise<void>;
  resume(placement: Placement): Promise<void>;

  /** Remove the placement. With keepState, keep the /workspace and /state data. */
  /** With sandboxId, remove the data also if the placement does not exist now. */
  remove(placement: Placement, options: { keepState: boolean; sandboxId?: string }): Promise<void>;

  /**
   * Give the local command that opens an interactive terminal in the placement.
   * The caller runs the command with its own terminal. Only if
   * capabilities.interactive is true.
   */
  interactive(placement: Placement, request: InteractiveRequest): Promise<LocalCommand>;

  /** Return null if the backend does not have this placement. */
  inspect(placement: Placement): Promise<PlacementInfo | null>;
  list(): Promise<PlacementInfo[]>;

  /**
   * Optional: this backend can attach credentials to the requests of a sandbox
   * outside the sandbox. Thus the sandbox does not hold them. Not there: the
   * backend cannot do this, and a credential must be in the sandbox.
   */
  readonly requestRules?: RequestRules;

  /**
   * Optional: this backend can run the Docker host sandbox of a sandbox (docs/docker-design.md, section 4). Not
   * there: the backend has no Docker host; the Docker commands of a sandbox use a different way, or none.
   */
  readonly dockerHosts?: DockerHosts;
}

/**
 * The Docker host sandboxes of a backend (docs/docker-design.md, section 4). A Docker host runs root dockerd and the
 * Docker broker for one agent sandbox. It has no port and no sandbox token. The control plane reaches it only through
 * `dial`. `start`, `stop`, `remove` and `inspect` of the Backend apply to its placement too.
 */
export interface DockerHosts {
  /** Make the Docker host of a sandbox and start it. */
  create(request: DockerHostRequest): Promise<Placement>;
  /**
   * Open a byte stream to a port in the Docker host: the broker port, or a host port that the broker recorded for a
   * container of the sandbox. The Docker host starts dockerd and the broker first if they do not run. The promise
   * fails with the reason when the Docker host refuses the port or cannot connect.
   */
  dial(placement: Placement, target: DockerDialTarget): Promise<ByteStream>;
  /** The Docker hosts of this backend, with the sandbox and the owner of each. */
  list(): Promise<DockerHostInfo[]>;
}

export interface DockerHostRequest {
  /** The agent sandbox. */
  sandboxId: SandboxId;
  /** The owner of the agent sandbox (a label: the idle check finds the record). */
  userId: string;
  name: string;
  /** The disk image: one with dockerd and sand-docker-dial (base recipe 17 or later). */
  image: string;
  limits: { cpus: number; memoryMb: number; diskGb: number };
  /** The egress of the agent sandbox. The Docker host gets no request rules (no token). */
  egress: EgressPolicy;
}

export interface DockerDialTarget {
  /**
   * The broker port (2375), or a host port that the broker recorded. With `container`: a container port that the broker
   * recorded for that container.
   */
  port: number;
  /** The ID of a container of the sandbox (the port forwarder dials a route by its container). */
  container?: string;
  /** The agent sandbox: the broker scope and the label of its objects. */
  sandboxId: SandboxId;
  /** "deny": the egress of the sandbox is not open. */
  egress: "open" | "deny";
  /** The limits of one container. */
  cpus?: number;
  memoryMb?: number;
  /** The image of the BuildKit builder, by digest: the mirror of the deployment (SAND_DOCKER_BUILDKIT_IMAGE). */
  buildkitImage?: string;
}

export interface DockerHostInfo {
  placement: Placement;
  sandboxId: SandboxId;
  userId: string;
  state: PlacementState;
}

/** A byte stream with a half-close in each direction. */
export interface ByteStream {
  write(data: Uint8Array): void;
  /** The end of the data in this direction. The other direction stays open. */
  end(): void;
  /** Close both directions. */
  close(): void;
  /** Set the handlers. The stream keeps the data that comes before this call. */
  attach(handlers: ByteStreamHandlers): void;
}

export interface ByteStreamHandlers {
  data(chunk: Uint8Array): void;
  /** The other side ended its data. */
  end(): void;
  /** The stream is closed. `error`: the reason, if it is not a normal end. */
  close(error?: string): void;
}

/**
 * The rules for the requests of one placement. A part of the platform that is
 * outside the sandbox applies them, for example an egress proxy. A program in
 * the sandbox cannot read or change them.
 */
export interface RequestRules {
  /**
   * The headers in which the backend gives the original host, and the original
   * path and query, of a request that a rule sends to a different address.
   * The backend replaces a value that the sandbox sent in a forwarded request.
   */
  readonly forwardHeaders: { host: string; target: string };
  /**
   * Replace all rules of the placement. The rules apply only to new requests,
   * and they stay when the placement stops and starts. The call returns when
   * the rules are in effect, as far as the backend can tell.
   *
   * `allowHosts`: more hosts ("name" or "*.<domain>") that the egress lets out in the modes "deny" and "allow-list",
   * with no rule and no header (the public feeds and the content hosts of the feeds, docs/package-feeds.md). The mode
   * "open" needs none.
   */
  setRules(placement: Placement, rules: RequestRule[], allowHosts?: readonly string[]): Promise<void>;
  /**
   * Optional: the sandbox token in the rules of the placement, or null if it has no rules.
   * Only a backend whose proxy runs on the computer of the engineer gives it: the CLI
   * sends its hash to the control plane, thus the control plane keeps a token that works.
   */
  held?(placement: Placement): Promise<string | null>;
}

/** The forward headers of the egress proxy of a Docker sandbox (src/proxy/proxy.ts). */
export const LOCAL_FORWARD_HEADERS = { host: "x-sand-original-host", target: "x-sand-original-target" } as const;

/** One rule. The first rule that matches a request applies. */
export interface RequestRule {
  /** The host name of the request, for example "management.azure.com". */
  host: string;
  /** The protocol of the request. Default: "https". */
  scheme?: "https" | "http";
  /**
   * The port of the request. Default: the default port of the scheme. Only a proxy on the
   * computer of the engineer can match a different port: the Azure egress proxy cannot.
   */
  port?: number;
  /**
   * The path of the request, with no query. A last "*" matches all text that follows, also
   * over more segments ("/gateway/*"). Not there: all paths.
   */
  path?: string;
  /** The methods of the request, in upper case. Not there: all methods. */
  methods?: string[];
  /** Set these headers on the request. A value replaces the value that the request has. */
  headers: Record<string, string>;
  /**
   * Send the request to this address, not to `host`. The method, the body and
   * the query stay. The path is `path`. The original host and target go in the
   * `forwardHeaders`.
   */
  forward?: { host: string; scheme?: "https" | "http"; path: string };
}

export interface BackendCapabilities {
  suspend: boolean;
  interactive: boolean;
}

export interface InteractiveRequest {
  /** The command to run. Default: a login shell. */
  argv?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

/** A command that the caller runs on the local computer. */
export interface LocalCommand {
  argv: string[];
  env?: Record<string, string>;
  /**
   * If this is set, the caller does not start `argv`. It calls this function,
   * which connects the terminal of this process and gives the exit code.
   */
  run?: () => Promise<number>;
}

export interface CreateRequest {
  sandboxId: SandboxId;
  generation: number;
  spec: SandboxSpec;
}

/**
 * The state of a placement as the backend reports it.
 * - "starting" and "stopping": a change is in progress. Wait; do not act as if the change is complete.
 * - "failed": the backend cannot run the placement.
 * - "unknown": the backend reports a state that sand does not know (`detail` has its name). Never read it as "stopped".
 */
export type PlacementState = "starting" | "running" | "stopping" | "stopped" | "suspended" | "failed" | "unknown";

/** The states that do not change by themselves: a record of the engine can have them. */
export const SETTLED_PLACEMENT_STATES = ["running", "stopped", "suspended", "failed"] as const;
export type SettledPlacementState = (typeof SETTLED_PLACEMENT_STATES)[number];

export function isSettled(state: PlacementState): state is SettledPlacementState {
  return (SETTLED_PLACEMENT_STATES as readonly string[]).includes(state);
}

export interface PlacementInfo {
  placement: Placement;
  sandboxId: SandboxId;
  name: string;
  state: PlacementState;
  /** The name of the state in the backend, for example the Azure state. For messages and logs only. */
  detail?: string;
}
