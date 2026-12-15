import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import { IMAGE_VERSION_PATH } from "../version.ts";
import { NETWORK_WAIT_SCRIPT } from "../contract/sandbox-network.ts";
import type {
  Backend,
  BackendCapabilities,
  CreateRequest,
  InteractiveRequest,
  LocalCommand,
  PlacementInfo,
  PlacementState,
  RequestRule,
  RequestRules,
} from "../contract/backend.ts";
import {
  SandError,
  STATE_DIR,
  WORKSPACE_DIR,
  type BackendKind,
  type ExecRequest,
  type ExecResult,
  type Placement,
} from "../contract/types.ts";

interface FakeFile {
  data: string; // base64
  mode: number;
}

interface FakeSandbox {
  ref: string;
  sandboxId: string;
  name: string;
  generation: number;
  state: PlacementState;
  /** The raw state for `PlacementInfo.detail` (see `setState`). */
  detail?: string;
  env: Record<string, string>;
  files: Record<string, FakeFile>;
}

export interface FakeBackendOptions {
  /** If set, the backend keeps its data in this JSON file between processes. */
  persistPath?: string;
  /** The kind that the backend reports. A test of a move needs two backends. Default: "fake". */
  kind?: BackendKind;
  /** Give the backend the `requestRules` capability. The backend keeps the rules in `rules`. */
  requestRules?: boolean;
  /** The recipe number of each image (see IMAGE_VERSION). A sandbox of such an image has the number in IMAGE_VERSION_PATH. */
  imageVersions?: Record<string, number>;
  /** Each start waits for the promise of this function; in this time the sandbox is "starting". Default: no wait. */
  startGate?: () => Promise<void>;
}

const encoder = new TextEncoder();

/**
 * A backend with no real compute. It knows a small set of commands:
 * echo, cat, pwd, printenv, true, false, and `sh -c "exit N"`.
 * Use it for the tests of the engine and the CLI.
 */
export class FakeBackend implements Backend {
  readonly kind: BackendKind;
  readonly capabilities: BackendCapabilities = { suspend: true, interactive: false };

  readonly requestRules?: RequestRules;
  /** The last rules for each placement ref. Only with the `requestRules` option. */
  readonly rules = new Map<string, RequestRule[]>();
  /** The last allow hosts (setRules) for each placement ref. Only with the `requestRules` option. */
  readonly allowHosts = new Map<string, string[]>();

  private readonly persistPath: string | undefined;
  private readonly imageVersions: Record<string, number>;
  private sandboxes: Record<string, FakeSandbox> = {};
  private counter = 0;
  private readonly startGate: (() => Promise<void>) | undefined;
  /** The number of calls of `start` that changed the state. For tests. */
  stateStarts = 0;

  constructor(options: FakeBackendOptions = {}) {
    this.persistPath = options.persistPath;
    this.kind = options.kind ?? "fake";
    this.imageVersions = options.imageVersions ?? {};
    this.startGate = options.startGate;
    if (options.requestRules) {
      this.requestRules = {
        forwardHeaders: { host: "x-fake-original-host", target: "x-fake-original-target" },
        setRules: async (placement, rules, allowHosts) => {
          if (!this.knows(placement.ref)) throw new SandError("not_found", `no fake sandbox "${placement.ref}"`);
          this.rules.set(placement.ref, structuredClone(rules));
          this.allowHosts.set(placement.ref, [...(allowHosts ?? [])]);
        },
      };
    }
    if (this.persistPath && existsSync(this.persistPath)) {
      const saved = JSON.parse(readFileSync(this.persistPath, "utf8")) as {
        counter: number;
        sandboxes: Record<string, FakeSandbox>;
      };
      this.counter = saved.counter;
      this.sandboxes = saved.sandboxes;
    }
  }

  /** True if the backend has the placement `ref` (a subclass can add its own kinds of placement). */
  protected knows(ref: string): boolean {
    return !!this.sandboxes[ref];
  }

  async create(request: CreateRequest): Promise<Placement> {
    const ref = `fake-${++this.counter}`;
    this.sandboxes[ref] = {
      ref,
      sandboxId: request.sandboxId,
      name: request.spec.name,
      generation: request.generation,
      state: "running",
      env: { ...request.spec.env },
      files: {},
    };
    const recipe = this.imageVersions[request.spec.image];
    if (recipe !== undefined) {
      this.sandboxes[ref].files[IMAGE_VERSION_PATH] = { data: toBase64(encoder.encode(`${recipe}
`)), mode: 0o644 };
    }
    this.persist();
    return { backend: this.kind, ref, generation: request.generation };
  }

  async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    const sandbox = this.running(placement);
    const [command, ...args] = request.argv;
    const cwd = request.cwd ?? WORKSPACE_DIR;
    const env = { ...sandbox.env, ...request.env };
    const ok = (text: string | Uint8Array): ExecResult => ({
      exitCode: 0,
      stdout: typeof text === "string" ? encoder.encode(text) : text,
      stderr: new Uint8Array(),
    });
    const fail = (exitCode: number, text = ""): ExecResult => ({
      exitCode,
      stdout: new Uint8Array(),
      stderr: encoder.encode(text),
    });

    switch (command) {
      case "true":
        return ok("");
      case "false":
        return fail(1);
      case "echo":
        return ok(`${args.join(" ")}\n`);
      case "pwd":
        return ok(`${cwd}\n`);
      case "printenv": {
        const value = env[args[0] ?? ""];
        return value === undefined ? fail(1) : ok(`${value}\n`);
      }
      case "cat": {
        if (args.length === 0) return ok(request.stdin ?? new Uint8Array());
        const file = sandbox.files[resolvePath(cwd, args[0] ?? "")];
        if (!file) return fail(1, `cat: ${args[0]}: No such file or directory\n`);
        return ok(fromBase64(file.data));
      }
      case "sh": {
        // The network of a fake sandbox is ready at once (src/contract/sandbox-network.ts).
        if (args[0] === "-c" && args[1] === NETWORK_WAIT_SCRIPT) return ok("");
        const match = args[0] === "-c" ? /^exit (\d+)$/.exec(args[1] ?? "") : null;
        if (match) return fail(Number(match[1]));
        return fail(127, "fake sh: only `sh -c \"exit N\"` is available\n");
      }
      default:
        return fail(127, `${command}: command not found\n`);
    }
  }

  async putFile(placement: Placement, path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    const sandbox = this.running(placement);
    sandbox.files[resolvePath(WORKSPACE_DIR, path)] = { data: toBase64(data), mode };
    this.persist();
  }

  async getFile(placement: Placement, path: string): Promise<Uint8Array> {
    const sandbox = this.running(placement);
    const file = sandbox.files[resolvePath(WORKSPACE_DIR, path)];
    if (!file) throw new SandError("not_found", `no file "${path}" in the sandbox`);
    return fromBase64(file.data);
  }

  async stop(placement: Placement): Promise<void> {
    const sandbox = this.find(placement);
    sandbox.state = "stopped";
    // A real stop loses all data that is not in /workspace or /state. The files of the image stay.
    for (const path of Object.keys(sandbox.files)) {
      if (!isPersistent(path) && path !== IMAGE_VERSION_PATH) delete sandbox.files[path];
    }
    this.persist();
  }

  async start(placement: Placement): Promise<void> {
    const sandbox = this.find(placement);
    if (sandbox.state === "running") return;
    this.stateStarts++;
    delete sandbox.detail;
    if (this.startGate) {
      sandbox.state = "starting";
      await this.startGate();
    }
    sandbox.state = "running";
    this.persist();
  }

  /** Set the state that the backend reports, as a real backend can change it by itself (for example an idle stop). For tests. */
  setState(ref: string, state: PlacementState, detail?: string): void {
    const sandbox = this.sandboxes[ref];
    if (!sandbox) throw new SandError("not_found", `no placement "${ref}"`);
    sandbox.state = state;
    if (detail === undefined) delete sandbox.detail;
    else sandbox.detail = detail;
    this.persist();
  }

  async suspend(placement: Placement): Promise<void> {
    this.running(placement).state = "suspended";
    this.persist();
  }

  async resume(placement: Placement): Promise<void> {
    const sandbox = this.find(placement);
    if (sandbox.state !== "suspended") {
      throw new SandError("bad_state", `the placement "${placement.ref}" is not suspended`);
    }
    sandbox.state = "running";
    this.persist();
  }

  async remove(placement: Placement, _options: { keepState: boolean }): Promise<void> {
    delete this.sandboxes[placement.ref];
    this.persist();
  }

  async interactive(_placement: Placement, _request: InteractiveRequest): Promise<LocalCommand> {
    throw new SandError("unsupported", "the fake backend has no interactive terminal");
  }

  async inspect(placement: Placement): Promise<PlacementInfo | null> {
    const sandbox = this.sandboxes[placement.ref];
    return sandbox ? this.toInfo(sandbox) : null;
  }

  async list(): Promise<PlacementInfo[]> {
    return Object.values(this.sandboxes).map((sandbox) => this.toInfo(sandbox));
  }

  private toInfo(sandbox: FakeSandbox): PlacementInfo {
    return {
      placement: { backend: this.kind, ref: sandbox.ref, generation: sandbox.generation },
      sandboxId: sandbox.sandboxId,
      name: sandbox.name,
      state: sandbox.state,
      ...(sandbox.detail ? { detail: sandbox.detail } : {}),
    };
  }

  private find(placement: Placement): FakeSandbox {
    const sandbox = this.sandboxes[placement.ref];
    if (!sandbox) throw new SandError("not_found", `no placement "${placement.ref}"`);
    return sandbox;
  }

  private running(placement: Placement): FakeSandbox {
    const sandbox = this.find(placement);
    if (sandbox.state !== "running") {
      throw new SandError("bad_state", `the placement "${placement.ref}" is ${sandbox.state}`);
    }
    return sandbox;
  }

  private persist(): void {
    if (!this.persistPath) return;
    mkdirSync(dirname(this.persistPath), { recursive: true });
    writeFileSync(
      this.persistPath,
      JSON.stringify({ counter: this.counter, sandboxes: this.sandboxes }),
    );
  }
}

function resolvePath(cwd: string, path: string): string {
  return posix.resolve(cwd, path);
}

function isPersistent(path: string): boolean {
  return [WORKSPACE_DIR, STATE_DIR].some((root) => path === root || path.startsWith(`${root}/`));
}

function toBase64(data: Uint8Array): string {
  return Buffer.from(data).toString("base64");
}

function fromBase64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64"));
}

