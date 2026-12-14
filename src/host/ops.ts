/**
 * The operations of the local agent on the Docker engine of the computer (docs/host-agent.md, section 3.3). The list
 * is fixed here: the control plane gives an operation and its checked arguments, never a Docker argument.
 */
import { DEFAULT_IMAGE, SandError, type BackendKind, type SandboxRecord } from "../contract/types.ts";
import type { Engine } from "../engine/engine.ts";
import { getHarness } from "../harness/registry.ts";
import { COMPUTER_LABEL, HostError, MAX_SANDBOXES, type HostArgs, type HostErrorCode, type HostOp, type HostResult, type SandboxResult } from "./protocol.ts";

/** What the operations need. The CLI gives the real parts (src/cli/host.ts); a test gives fakes. */
export interface HostOpsOptions {
  engine: Engine;
  /** The ID of this computer: the label `sand.computer` of each sandbox of the agent. */
  computerId: string;
  /** The images that the agent makes sandboxes from. The first is the default. */
  images: string[];
  /** "docker". A test uses "fake". */
  backend?: BackendKind;
  /** The credentials mode of a new sandbox: that of `sand new` for the address of the control plane. */
  credentials?: "outside" | "inside";
  version: string;
  platform: string;
  /** The state of the Docker engine. */
  docker(): Promise<"ok" | "unavailable">;
  /**
   * Connect a sandbox that runs, as `sand agent` does: the token and the settings, the MCP settings, and `sand-link`.
   * Give the `sand-link` endpoint (null: the image has no `sand-link`).
   */
  connect(record: SandboxRecord): Promise<string | null>;
  /** Tell the control plane the state of a sandbox (`PUT /v1/sandboxes/<id>`), with the endpoint when it is known. */
  report(record: SandboxRecord, endpoint?: string | null): Promise<void>;
}

/** The images that a new agent allows: the default image of `sand new` and the images of `--image`. */
export function imageList(extra: readonly string[]): string[] {
  return [...new Set([DEFAULT_IMAGE, ...extra])];
}

export class HostOps {
  private readonly backend: BackendKind;

  constructor(private readonly options: HostOpsOptions) {
    this.backend = options.backend ?? "docker";
  }

  /** Do one operation. Each failure is a HostError with a code of the protocol. */
  async run<O extends HostOp>(op: O, args: HostArgs<O>): Promise<HostResult<O>> {
    try {
      return (await this.dispatch(op, args)) as HostResult<O>;
    } catch (error) {
      if (error instanceof HostError) throw error;
      if (error instanceof SandError) throw new HostError(CODES[error.code] ?? "backend", error.message);
      throw new HostError("backend", error instanceof Error ? error.message : String(error));
    }
  }

  /** The sandboxes of this agent (a delete takes a sandbox out of the catalog). */
  own(): SandboxRecord[] {
    return this.options.engine.list().filter((record) => record.spec.labels?.[COMPUTER_LABEL] === this.options.computerId);
  }

  private async dispatch(op: HostOp, args: unknown): Promise<unknown> {
    switch (op) {
      case "ping":
        return { version: this.options.version, platform: this.options.platform, docker: await this.options.docker(), sandboxes: this.own().length };
      case "create":
        return this.create(args as HostArgs<"create">);
      case "start":
        return this.start((args as HostArgs<"start">).sandboxId);
      case "stop":
        return this.stop((args as HostArgs<"stop">).sandboxId);
      case "delete":
        return this.remove((args as HostArgs<"delete">).sandboxId);
      case "agent":
        return this.connect(this.mine((args as HostArgs<"agent">).sandboxId));
      case "revoked":
        // The agent (src/host/agent.ts) stops after the answer.
        return {};
    }
  }

  /** The sandbox of an ID, only when this agent made it. A sandbox of `sand new` is "not found". */
  private mine(sandboxId: string): SandboxRecord {
    const record = this.own().find((entry) => entry.id === sandboxId);
    if (!record) throw new HostError("not_found", `this computer has no sandbox ${sandboxId} of the local agent`);
    return record;
  }

  private async create(args: HostArgs<"create">): Promise<SandboxResult> {
    const image = args.image ?? this.options.images[0] ?? DEFAULT_IMAGE;
    if (!this.options.images.includes(image)) throw new HostError("refused", `the image "${image}" is not in the list of this computer ("sand host enable --image")`);
    let chat = false;
    try {
      chat = getHarness(args.harness).chat === true;
    } catch {
      chat = false;
    }
    if (!chat) throw new HostError("refused", `the harness "${args.harness}" has no chat session`);
    if (this.own().length >= MAX_SANDBOXES) throw new HostError("conflict", `this computer has ${MAX_SANDBOXES} sandboxes of the local agent; delete one first`);
    if (this.options.engine.list().some((record) => record.id === args.sandboxId)) throw new HostError("conflict", `a sandbox with the ID ${args.sandboxId} exists`);
    const record = await this.options.engine.create(
      {
        name: args.name,
        backend: this.backend,
        image,
        harness: args.harness,
        ...(this.options.credentials ? { credentials: this.options.credentials } : {}),
        labels: { [COMPUTER_LABEL]: this.options.computerId },
      },
      { id: args.sandboxId },
    );
    return this.connect(record);
  }

  private async start(sandboxId: string): Promise<SandboxResult> {
    const record = this.mine(sandboxId);
    const started = await this.options.engine.start(record.id);
    await this.options.report(started);
    return { sandboxId, state: started.state };
  }

  private async stop(sandboxId: string): Promise<SandboxResult> {
    const record = this.mine(sandboxId);
    const stopped = await this.options.engine.stop(record.id);
    await this.options.report(stopped);
    return { sandboxId, state: stopped.state };
  }

  private async remove(sandboxId: string): Promise<SandboxResult> {
    const record = this.mine(sandboxId);
    await this.options.engine.delete(record.id);
    return { sandboxId, state: "deleted" };
  }

  /** The `agent` operation: connect the sandbox and give the control plane its `sand-link` endpoint. */
  private async connect(record: SandboxRecord): Promise<SandboxResult> {
    if (record.state !== "running") throw new HostError("bad_state", `the sandbox ${record.id} is ${record.state}; start it first`);
    const endpoint = await this.options.connect(record);
    await this.options.report(record, endpoint);
    return { sandboxId: record.id, state: record.state, endpoint };
  }
}

const CODES: Partial<Record<string, HostErrorCode>> = {
  not_found: "not_found",
  conflict: "conflict",
  bad_state: "bad_state",
  invalid: "refused",
  unsupported: "refused",
  backend: "backend",
};
