/**
 * The operations of the local agent on the Docker engine of the computer (docs/host-agent.md, section 3.3). The list
 * is fixed here: the control plane gives an operation and its checked arguments, never a Docker argument.
 */
import { CLONE_PRELUDE, cloneSteps, type RepositoryCheck } from "../contract/repo-spec.ts";
import { DEFAULT_IMAGE, SandError, type BackendKind, type ResourceLimits, type SandboxRecord } from "../contract/types.ts";
import { writeInstructions } from "../control/instructions.ts";
import { cloneTargets } from "../cli/repo-options.ts";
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
  /**
   * Wait until the address record of a new `sand-link` endpoint is published (src/host/record.ts). The control plane
   * gets the endpoint only after it: an earlier dial fails, and its resolver keeps the negative answer.
   */
  published?(endpoint: string): Promise<void>;
  /** Tell the control plane the state of a sandbox (`PUT /v1/sandboxes/<id>`), with the endpoint when it is known. */
  report(record: SandboxRecord, endpoint?: string | null): Promise<void>;
  /** Where the Git proxy clones a repository (`GET /v1/repositories/check`), as for `sand new --repo`. */
  checkRepository(repo: string): Promise<RepositoryCheck>;
  /**
   * The Docker objects (volumes, containers) that exist for a sandbox ID, with their labels. The Docker backend uses a
   * volume that exists, thus the agent refuses an ID with an object that it did not make (section 3.3).
   */
  objectsOf?(sandboxId: string): Promise<Array<{ name: string; labels: Record<string, string> }>>;
  log?(line: string): void;
}

/**
 * The size of a sandbox of the agent: fixed, not from the control plane. The Docker backend gives no limit to a
 * sandbox with no `limits`; a control plane must not use all the CPU and memory of the computer.
 */
export const HOST_LIMITS: Required<Pick<ResourceLimits, "cpus" | "memoryMb">> = { cpus: 2, memoryMb: 4096 };

/**
 * The most processes and threads in a sandbox container of the agent (`docker run --pids-limit`; the Docker backend of
 * `sand host run` sets it). It stops a fork bomb. 4096 is more than a parallel build uses (a compiler with one thread
 * for each CPU, a test runner with its workers, a language server); the Docker broker gives each of its containers 2048.
 */
export const HOST_PIDS = 4096;

/** The egress of a sandbox of the agent (docs/host-agent.md, section 8): why it is "open". */
export const HOST_EGRESS = { mode: "open", allowHosts: [] } as const;

/** The images that a new agent allows: the default image of `sand new` and the images of `--image`. */
export function imageList(extra: readonly string[]): string[] {
  return [...new Set([DEFAULT_IMAGE, ...extra])];
}

/** A create that a delete cancelled: the create removes its sandbox and fails. */
class Cancelled extends Error {}

export class HostOps {
  private readonly backend: BackendKind;
  /** The creates that run now: the sandbox ID to "a delete came". */
  private readonly creating = new Map<string, { cancelled: boolean }>();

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

  /** After a revoke: stop each sandbox of the agent that runs. The workspaces stay; the person deletes them. */
  async stopAll(): Promise<string[]> {
    const stopped: string[] = [];
    for (const record of this.own()) {
      if (record.state !== "running") continue;
      try {
        await this.options.engine.stop(record.id);
        stopped.push(record.id);
      } catch (error) {
        this.options.log?.(`the stop of ${record.id} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return stopped;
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
    // The creates that run now count too: two creates at the same time must not both pass the limit.
    const counted = new Set([...this.own().map((record) => record.id), ...this.creating.keys()]);
    if (counted.size >= MAX_SANDBOXES) throw new HostError("conflict", `this computer has ${MAX_SANDBOXES} sandboxes of the local agent; delete one first`);
    if (this.creating.has(args.sandboxId) || this.options.engine.list().some((record) => record.id === args.sandboxId)) {
      throw new HostError("conflict", `a sandbox with the ID ${args.sandboxId} exists`);
    }
    const state = { cancelled: false };
    this.creating.set(args.sandboxId, state);
    let made = false;
    try {
      // A volume or a container of this ID that the agent did not make (for example of a sandbox of `sand new` with a
      // different SAND_HOME): the new sandbox would mount its workspace. Refuse the ID.
      const foreign = ((await this.options.objectsOf?.(args.sandboxId)) ?? []).filter((item) => item.labels[COMPUTER_LABEL] !== this.options.computerId);
      if (foreign.length > 0) {
        throw new HostError("conflict", `the Docker engine has ${foreign.map((item) => item.name).join(", ")} for the ID ${args.sandboxId}, not of this agent; the agent does not use them`);
      }
      // The repositories first: a repository that the person cannot clone fails before the container.
      const clones = args.repos?.length ? await cloneTargets(args.repos, (repo) => this.options.checkRepository(repo)) : [];
      const check = () => {
        if (state.cancelled) throw new Cancelled(`the control plane deleted the sandbox ${args.sandboxId} during its create`);
      };
      check();
      made = true;
      const record = await this.options.engine.create(
        {
          name: args.name,
          backend: this.backend,
          image,
          harness: args.harness,
          ...(this.options.credentials ? { credentials: this.options.credentials } : {}),
          limits: { ...HOST_LIMITS },
          egress: { mode: HOST_EGRESS.mode, allowHosts: [] },
          // The label of the computer last: the control plane cannot set it.
          labels: { ...(args.labels ?? {}), [COMPUTER_LABEL]: this.options.computerId },
        },
        { id: args.sandboxId },
      );
      check();
      if (record.state !== "running") throw new HostError("bad_state", `the new sandbox ${record.id} is ${record.state}`);
      const endpoint = await this.options.connect(record);
      check();
      if (endpoint) await this.options.published?.(endpoint);
      check();
      if (args.instructions) {
        await writeInstructions(
          { putFile: (path, data, mode) => this.options.engine.putFile(record.id, path, data, mode), getFile: (path) => this.options.engine.getFile(record.id, path) },
          args.instructions,
        );
      }
      // The same commands as `sand new --repo`: a fixed shell text, then each field as one argument.
      for (const { spec, url } of clones) {
        for (const step of cloneSteps(url, spec)) {
          check();
          const result = await this.options.engine.exec(record.id, { argv: ["sh", "-c", CLONE_PRELUDE, "sh", ...step], cwd: "/tmp" });
          if (result.exitCode !== 0) {
            const reason = new TextDecoder().decode(result.stderr).trim().split("\n").at(-1) || `exit code ${result.exitCode}`;
            throw new HostError("backend", `the clone of ${spec.repo} failed: ${reason}`);
          }
        }
      }
      check();
      await this.options.report(record, endpoint);
      check();
      return { sandboxId: record.id, state: record.state, endpoint };
    } catch (error) {
      // A create that did not finish leaves no container: the control plane has a failed record only.
      if (made) {
        await this.options.engine.delete(args.sandboxId).catch((failure: unknown) => {
          if (!(failure instanceof SandError && failure.code === "not_found")) {
            this.options.log?.(`the sandbox ${args.sandboxId} of a failed create was not deleted: ${failure instanceof Error ? failure.message : String(failure)}`);
          }
        });
      }
      if (error instanceof Cancelled) throw new HostError("conflict", error.message);
      throw error;
    } finally {
      this.creating.delete(args.sandboxId);
    }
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
    // A create that runs now: it removes its sandbox at its next step (a delete after a time-out of the control plane).
    const running = this.creating.get(sandboxId);
    if (running) {
      running.cancelled = true;
      return { sandboxId, state: "deleted" };
    }
    const record = this.mine(sandboxId);
    await this.options.engine.delete(record.id);
    return { sandboxId, state: "deleted" };
  }

  /** The `agent` operation: connect the sandbox and give the control plane its `sand-link` endpoint. */
  private async connect(record: SandboxRecord): Promise<SandboxResult> {
    if (record.state !== "running") throw new HostError("bad_state", `the sandbox ${record.id} is ${record.state}; start it first`);
    const endpoint = await this.options.connect(record);
    if (endpoint) await this.options.published?.(endpoint);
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
