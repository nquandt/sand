import type {
  Backend,
  BackendCapabilities,
  CreateRequest,
  InteractiveRequest,
  LocalCommand,
  PlacementInfo,
  PlacementState,
} from "../contract/backend.ts";
import { type BackendKind, type ExecRequest, type ExecResult, type Placement, SandError } from "../contract/types.ts";
import type { CloudSandbox, ControlClient, CloudState } from "../client/control.ts";
import { deviceEndpoint, ensureLink, runLinkTerminal } from "../client/link.ts";

/**
 * The cloud backend of the `sand` CLI when there is a control plane.
 *
 * The control plane makes the cloud sandboxes with its own identity (see
 * docs/control-plane.md). Thus the engineer needs no role on the cloud
 * resources, and the web app can do the same operations. This backend is
 * only a client of the control plane.
 *
 * The reference of a placement is the ID of the sandbox: the control plane
 * keeps the reference of the cloud provider.
 */
export class ControlBackend implements Backend {
  readonly kind: BackendKind = "azure";
  readonly capabilities: BackendCapabilities = { suspend: false, interactive: true };

  constructor(
    private readonly control: ControlClient,
    /** The folder with the key of this computer for connections to sandboxes. */
    private readonly home: string,
  ) {}

  async create(request: CreateRequest): Promise<Placement> {
    const { spec, sandboxId, generation } = request;
    await this.control.createSandbox({
      sandboxId,
      generation,
      name: spec.name,
      image: spec.image,
      harness: spec.harness,
      identity: spec.identity,
      spec: { env: spec.env, limits: spec.limits, egress: spec.egress, labels: spec.labels, ...(spec.feeds ? { feeds: spec.feeds } : {}) },
    });
    return { backend: this.kind, ref: sandboxId, generation };
  }

  exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    return this.control.execSandbox(placement.ref, request);
  }

  putFile(placement: Placement, path: string, data: Uint8Array, mode?: number): Promise<void> {
    return this.control.putSandboxFile(placement.ref, path, data, mode);
  }

  getFile(placement: Placement, path: string): Promise<Uint8Array> {
    return this.control.getSandboxFile(placement.ref, path);
  }

  async stop(placement: Placement): Promise<void> {
    await this.control.sandboxAction(placement.ref, "stop");
  }

  async start(placement: Placement): Promise<void> {
    await this.control.sandboxAction(placement.ref, "start");
  }

  async suspend(): Promise<void> {
    throw new SandError("unsupported", "the cloud backend of the control plane does not have a suspend operation");
  }

  async resume(): Promise<void> {
    throw new SandError("unsupported", "the cloud backend of the control plane does not have a resume operation");
  }

  async remove(placement: Placement, options: { keepState: boolean }): Promise<void> {
    await this.control.removePlacement(placement.ref, options.keepState);
  }

  /** The terminal goes directly to the sandbox through the connection program (see docs/web.md). */
  async interactive(placement: Placement, request: InteractiveRequest): Promise<LocalCommand> {
    return {
      // Only for a display: `run` does the work.
      argv: ["sand-link", "connect", placement.ref, "--", ...(request.argv ?? ["bash", "-l"])],
      run: async () => {
        const allow = [await deviceEndpoint(this.home), await this.control.linkEndpoint().catch(() => null)];
        if (!allow[0]) {
          throw new SandError("unsupported", "this computer does not have the connection program (sand-link); build it from the folder link/");
        }
        const endpoint = await ensureLink(
          { exec: (_name, command) => this.exec(placement, command) },
          placement.ref,
          allow.filter((id): id is string => id !== null),
        );
        if (!endpoint) {
          throw new SandError("unsupported", "the image of the sandbox has no connection program (sand-link); build the image again");
        }
        // The cloud provider stops a sandbox that gets no request, and it does not count the data of a terminal.
        const alive = setInterval(() => void this.exec(placement, { argv: ["true"] }).catch(() => {}), KEEP_ALIVE_MS);
        try {
          return await runLinkTerminal(this.home, endpoint, {
            argv: request.argv && request.argv.length > 0 ? request.argv : ["bash", "-l"],
            cwd: request.cwd ?? "/workspace",
            env: request.env,
          });
        } finally {
          clearInterval(alive);
        }
      },
    };
  }

  async inspect(placement: Placement): Promise<PlacementInfo | null> {
    let sandbox: CloudSandbox;
    try {
      sandbox = await this.control.getSandbox(placement.ref);
    } catch (error) {
      if (error instanceof SandError && error.code === "not_found") return null;
      throw error;
    }
    const info = toInfo(sandbox);
    return info && info.placement.generation === placement.generation ? info : null;
  }

  async list(): Promise<PlacementInfo[]> {
    return (await this.control.sandboxes()).flatMap((sandbox) => toInfo(sandbox) ?? []);
  }
}

/** The time between two keep-alive requests of an open terminal. */
const KEEP_ALIVE_MS = 4 * 60 * 1000;

/**
 * The placement state for each state of the control plane (see `CloudState`). Null: no placement.
 * - "idle": Azure stopped the sandbox after a time with no activity. The next exec through the control plane
 *   resumes it, thus for the engine it is running.
 * - "retired": the sandbox has no compute, and a start makes new compute: for the engine it is stopped.
 */
const CLOUD_STATES: Record<CloudState, PlacementState | null> = {
  creating: null,
  starting: "starting",
  running: "running",
  idle: "running",
  stopping: "stopping",
  stopped: "stopped",
  suspended: "suspended",
  retired: "stopped",
  failed: "failed",
  unknown: "unknown",
  lost: null,
  moving: null,
};

/** Null: the control plane has no cloud placement of this sandbox. */
export function toInfo(sandbox: CloudSandbox): PlacementInfo | null {
  const state = CLOUD_STATES[sandbox.state] ?? null;
  if (!sandbox.cloud || !state) return null;
  return {
    placement: { backend: "azure", ref: sandbox.sandboxId, generation: sandbox.cloud.generation },
    sandboxId: sandbox.sandboxId,
    name: sandbox.name,
    state,
    detail: sandbox.state,
  };
}
