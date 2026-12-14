import { isSettled, type Backend, type InteractiveRequest, type LocalCommand, type PlacementInfo } from "../contract/backend.ts";
import {
  SandError,
  validateSpec,
  type BackendKind,
  type ExecRequest,
  type ExecResult,
  type Placement,
  type SandboxEvent,
  type SandboxEventType,
  type SandboxRecord,
  type SandboxSpec,
  type SandboxState,
  type WorkspaceOrigin,
} from "../contract/types.ts";
import { IMAGE_VERSION_PATH } from "../version.ts";
import type { Catalog } from "./catalog.ts";

export interface EngineOptions {
  catalog: Catalog;
  backends: Backend[];
  now?: () => Date;
  /** How long the source of a move stays as a rollback copy. Default: 168 hours. */
  rollbackHours?: number;
}

export interface MoveRequest {
  backend: BackendKind;
  /** The image for the sandbox on the new backend. */
  image: string;
  /** The credentials mode on the new backend (see SandboxSpec). Not there: the mode stays. */
  credentials?: "outside" | "inside";
  /** The lowest image recipe of the target, for example the recipe that can restore a session. */
  minImageVersion?: number;
}

/**
 * The engine has all the sandbox logic. The CLI calls it directly.
 * A control plane service will call the same engine later.
 */
export class Engine {
  private readonly catalog: Catalog;
  private readonly backends = new Map<BackendKind, Backend>();
  private readonly now: () => Date;
  private readonly rollbackHours: number;

  constructor(options: EngineOptions) {
    this.catalog = options.catalog;
    for (const backend of options.backends) this.backends.set(backend.kind, backend);
    this.now = options.now ?? (() => new Date());
    this.rollbackHours = options.rollbackHours ?? 168;
  }

  /**
   * Make a sandbox. `options.id`: the ID that the sandbox gets (the local agent, docs/host-agent.md: the control plane
   * chose it). Not there: a new ID.
   */
  async create(input: SandboxSpec, options: { id?: string } = {}): Promise<SandboxRecord> {
    // Deprecated (0.20.0): the project is the plain label "project". Sand gives it no meaning.
    const { project, ...rest } = input;
    const spec: SandboxSpec = project && input.labels?.project === undefined ? { ...rest, labels: { ...input.labels, project } } : rest;
    validateSpec(spec);
    if (options.id !== undefined) {
      if (!/^sbx_[0-9a-f]{20}$/.test(options.id)) throw new SandError("invalid", `"${options.id}" is not a sandbox ID`);
      if (this.catalog.get(options.id)) throw new SandError("conflict", `a sandbox with the ID ${options.id} exists`);
    }
    const backend = this.backend(spec.backend);
    // A name is not unique (0.20.0): the ID is the identity, and a name selects the newest sandbox (`resolve`).
    const time = this.now().toISOString();
    const record: SandboxRecord = {
      id: options.id ?? newSandboxId(),
      name: spec.name,
      project: null,
      spec,
      state: "creating",
      placement: null,
      generation: 1,
      previous: null,
      imageVersion: null,
      gateway: null,
      workspaces: [],
      createdAt: time,
      updatedAt: time,
    };
    this.catalog.insert(record);
    this.emit(record, "sandbox.creating", { backend: spec.backend, image: spec.image });
    try {
      record.placement = await backend.create({
        sandboxId: record.id,
        generation: record.generation,
        spec,
      });
    } catch (error) {
      this.save(record, "failed", "sandbox.failed", { error: messageOf(error) });
      throw asBackendError(error);
    }
    record.imageVersion = await this.readImageVersion(backend, record.placement);
    this.save(record, "running", "sandbox.running", { ref: record.placement.ref });
    return record;
  }

  /** Put new opaque labels on a sandbox (the catalog; a placement keeps the labels that it got at its start). */
  setLabels(nameOrId: string, labels: Record<string, string>): SandboxRecord {
    const record = this.get(nameOrId);
    const sand = Object.fromEntries(Object.entries(record.spec.labels ?? {}).filter(([key]) => key.startsWith("sand.")));
    const next: SandboxRecord = { ...record, spec: { ...record.spec, labels: { ...labels, ...sand } }, updatedAt: this.now().toISOString() };
    this.catalog.update(next);
    return next;
  }

  /** The sandbox of an ID, a name or an ID prefix (see `resolve`). */
  get(nameOrId: string): SandboxRecord {
    return this.resolve(nameOrId).record;
  }

  /**
   * Select a sandbox (docs/sandbox-updates-and-names.md, part 3):
   * 1. an ID selects its sandbox;
   * 2. a name selects the newest sandbox with that name; `others` are the older sandboxes with the name;
   * 3. a unique start of an ID (at least 4 characters, with or without "sbx_") selects its sandbox.
   */
  resolve(text: string): { record: SandboxRecord; others: SandboxRecord[] } {
    const exact = this.catalog.get(text);
    if (exact) return { record: exact, others: [] };
    const [newest, ...others] = this.catalog.byName(text);
    if (newest) return { record: newest, others };
    const prefix = text.startsWith("sbx_") ? text : `sbx_${text}`;
    if (/^sbx_[a-z0-9]{4,}$/.test(prefix)) {
      const found = this.catalog.byIdPrefix(prefix);
      if (found.length === 1) return { record: found[0]!, others: [] };
      if (found.length > 1) {
        throw new SandError("conflict", `the ID start "${text}" fits ${found.length} sandboxes: ${found.map((r) => shortId(r.id)).join(", ")}; give more of the ID`);
      }
    }
    throw new SandError("not_found", `no sandbox with the name or ID "${text}"`);
  }

  list(): SandboxRecord[] {
    return this.catalog.list();
  }

  events(nameOrId: string, afterSeq = 0): SandboxEvent[] {
    return this.catalog.events(this.get(nameOrId).id, afterSeq);
  }

  async exec(nameOrId: string, request: ExecRequest): Promise<ExecResult> {
    const { record, placement, backend } = this.placed(nameOrId, ["running"]);
    if (request.argv.length === 0) throw new SandError("invalid", "the command is empty");
    return wrap(() => backend.exec(placement, request));
  }

  /** Record the control plane that gave the sandbox its sandbox token. */
  setGateway(nameOrId: string, url: string | null): SandboxRecord {
    const record = this.get(nameOrId);
    if (record.gateway === url) return record;
    record.gateway = url;
    record.updatedAt = this.now().toISOString();
    this.catalog.update(record);
    return record;
  }

  /** Record a local Git checkout that a repository of the sandbox came from. */
  addWorkspace(nameOrId: string, origin: WorkspaceOrigin): SandboxRecord {
    const record = this.get(nameOrId);
    record.workspaces = [...record.workspaces.filter((w) => w.dir !== origin.dir), origin];
    record.updatedAt = this.now().toISOString();
    this.catalog.update(record);
    return record;
  }

  /** Give the local command that opens an interactive terminal in the sandbox. */
  async attach(nameOrId: string, request: InteractiveRequest = {}): Promise<LocalCommand> {
    const { placement, backend } = this.placed(nameOrId, ["running"]);
    if (!backend.capabilities.interactive) {
      throw new SandError("unsupported", `the "${backend.kind}" backend has no interactive terminal`);
    }
    return wrap(() => backend.interactive(placement, request));
  }

  async putFile(nameOrId: string, path: string, data: Uint8Array, mode?: number): Promise<void> {
    const { record, placement, backend } = this.placed(nameOrId, ["running"]);
    return wrap(() => backend.putFile(placement, path, data, mode));
  }

  async getFile(nameOrId: string, path: string): Promise<Uint8Array> {
    const { record, placement, backend } = this.placed(nameOrId, ["running"]);
    return wrap(() => backend.getFile(placement, path));
  }

  async stop(nameOrId: string): Promise<SandboxRecord> {
    const { record, placement, backend } = this.placed(nameOrId, ["running", "suspended", "stopped"]);
    if (record.state === "stopped") return record;
    await wrap(() => backend.stop(placement));
    this.save(record, "stopped", "sandbox.stopped", {});
    return record;
  }

  async start(nameOrId: string): Promise<SandboxRecord> {
    const { record, placement, backend } = this.placed(nameOrId, ["running", "suspended", "stopped"]);
    if (record.state === "running") return record;
    if (record.state === "suspended") await wrap(() => backend.resume(placement));
    else await wrap(() => backend.start(placement));
    this.save(record, "running", "sandbox.running", { ref: placement.ref });
    return record;
  }

  /**
   * Keep the image recipe of a sandbox whose compute is new (a roll, or a start that made new compute after a
   * retirement). `known`: the recipe that the control plane gave; else read it from the running sandbox.
   */
  async refreshImageVersion(nameOrId: string, known?: number): Promise<SandboxRecord> {
    const record = this.get(nameOrId);
    let version = known ?? null;
    if (version === null && record.placement && record.state === "running") {
      version = await this.readImageVersion(this.backend(record.placement.backend), record.placement);
    }
    if (version !== null && version !== record.imageVersion) {
      record.imageVersion = version;
      record.updatedAt = this.now().toISOString();
      this.catalog.update(record);
    }
    return record;
  }

  /** The control plane retired the compute of the sandbox: the record becomes stopped. A start makes new compute. */
  retired(nameOrId: string): SandboxRecord {
    const record = this.get(nameOrId);
    this.save(record, "stopped", "sandbox.stopped", { reason: "retired" });
    return record;
  }

  async suspend(nameOrId: string): Promise<SandboxRecord> {
    const { record, placement, backend } = this.placed(nameOrId, ["running", "suspended"]);
    if (record.state === "suspended") return record;
    if (!backend.capabilities.suspend) {
      throw new SandError("unsupported", `the "${backend.kind}" backend cannot suspend a sandbox`);
    }
    await wrap(() => backend.suspend(placement));
    this.save(record, "suspended", "sandbox.suspended", {});
    return record;
  }

  /**
   * Move the sandbox to a different backend. The move is a transaction:
   *
   * 1. Remove the rollback copy of an earlier move.
   * 2. Make a new, empty placement on the new backend.
   * 3. Stop the source. This is the fence: the source cannot write again.
   * 4. Commit: the record gets the new placement, and the source becomes the
   *    rollback copy.
   *
   * A failure before step 4 removes the new placement, and the source stays
   * in control. The engine copies no data: the caller takes the final checkpoint
   * of the session first, and the bridge in the new placement restores it
   * (docs/session-state.md, section 5).
   */
  async move(nameOrId: string, request: MoveRequest): Promise<SandboxRecord> {
    this.notMoving(nameOrId);
    // The data does not go through the engine (the session restore), thus a stopped sandbox can move too.
    const { record, placement: source, backend: from } = this.placed(nameOrId, ["running", "stopped"]);
    const wasRunning = record.state === "running";
    if (request.backend === source.backend) {
      throw new SandError("invalid", `the sandbox "${record.name}" is on the "${source.backend}" backend already`);
    }
    if (!request.image) throw new SandError("invalid", "the image is empty");
    const to = this.backend(request.backend);
    // Two placements of one sandbox on one backend are not possible, and the copy of an older move has old data.
    if (record.previous) await this.removePrevious(record, "a new move");

    const generation = record.generation + 1;
    const spec: SandboxSpec = {
      ...record.spec,
      backend: request.backend,
      image: request.image,
      ...(request.credentials ? { credentials: request.credentials } : {}),
    };
    this.save(record, "moving", "sandbox.moving", { from: source.backend, to: request.backend, generation });

    let target: Placement | null = null;
    let targetVersion: number | null = null;
    let sourceStopped = false;
    try {
      target = await to.create({ sandboxId: record.id, generation, spec });
      targetVersion = await this.readImageVersion(to, target);
      // A sandbox must not lose tools of its recipe in a move. The source stays in control.
      const needed = Math.max(record.imageVersion ?? 0, request.minImageVersion ?? 0);
      if (needed > 0 && (targetVersion === null || targetVersion < needed)) {
        throw new SandError(
          "unsupported",
          `the image "${spec.image}" has the recipe ${targetVersion ?? "(none)"}, and the move of "${record.name}" needs the recipe ${needed}; ` +
            `use an image of recipe ${needed} or newer (--image, or "sand image build" for docker)`,
        );
      }
      // The old generation must not write after the commit.
      sourceStopped = true;
      if (wasRunning) await from.stop(source);
    } catch (error) {
      const problems: string[] = [];
      if (target) {
        const made = target;
        await to
          .remove(made, { keepState: false, sandboxId: record.id })
          .catch((cleanup) => problems.push(`the new placement ${made.ref} stays: ${messageOf(cleanup)}`));
      }
      let state: SandboxState = wasRunning ? "running" : "stopped";
      if (sourceStopped && wasRunning) {
        // The stop failed. Make sure that the source runs.
        const info = await from.inspect(source).catch(() => null);
        if (info?.state === "stopped") {
          await from.start(source).catch(() => {
            state = "stopped";
          });
        }
      }
      this.save(record, state, "sandbox.move_failed", { error: messageOf(error), problems });
      throw asBackendError(error);
    }

    record.previous = {
      placement: source,
      image: record.spec.image,
      imageVersion: record.imageVersion,
      expiresAt: new Date(this.now().getTime() + this.rollbackHours * 3_600_000).toISOString(),
    };
    record.placement = target;
    record.generation = generation;
    record.spec = spec;
    record.imageVersion = targetVersion;
    this.save(record, "running", "sandbox.moved", {
      from: source.backend,
      to: request.backend,
      ref: target.ref,
      rollbackUntil: record.previous.expiresAt,
    });
    return record;
  }

  /**
   * Go back to the placement that the sandbox had before its last move.
   * The two placements change roles: the placement of now becomes the
   * rollback copy, thus no data is lost. The work that the sandbox did after
   * the move is not in the placement that runs after the rollback.
   */
  async rollback(nameOrId: string): Promise<SandboxRecord> {
    this.notMoving(nameOrId);
    const { record, placement: current, backend: from } = this.placed(nameOrId, ["running", "stopped"]);
    const previous = record.previous;
    if (!previous) throw new SandError("bad_state", `the sandbox "${record.name}" has no rollback copy`);
    const to = this.backend(previous.placement.backend);
    if (!(await wrap(() => to.inspect(previous.placement)))) {
      throw new SandError("not_found", `the rollback copy of "${record.name}" does not exist on the backend`);
    }
    if (record.state === "running") await wrap(() => from.stop(current));
    try {
      await to.start(previous.placement);
    } catch (error) {
      if (record.state === "running") await from.start(current).catch(() => undefined);
      throw asBackendError(error);
    }
    record.previous = {
      placement: current,
      image: record.spec.image,
      imageVersion: record.imageVersion,
      expiresAt: new Date(this.now().getTime() + this.rollbackHours * 3_600_000).toISOString(),
    };
    record.placement = previous.placement;
    record.imageVersion = previous.imageVersion ?? null;
    record.generation += 1;
    record.spec = { ...record.spec, backend: previous.placement.backend, image: previous.image };
    this.save(record, "running", "sandbox.rolled_back", {
      from: current.backend,
      to: previous.placement.backend,
      ref: previous.placement.ref,
    });
    return record;
  }

  /** Remove the rollback copy and its data. This cannot be undone. */
  async discardRollback(nameOrId: string): Promise<SandboxRecord> {
    this.notMoving(nameOrId);
    const record = this.get(nameOrId);
    if (!record.previous) throw new SandError("bad_state", `the sandbox "${record.name}" has no rollback copy`);
    await this.removePrevious(record, "a request");
    return record;
  }

  /**
   * Repair a sandbox that stays in the "moving" state, for example after the
   * CLI process stopped during a move. The source is in control: remove each
   * other placement of the sandbox, and set the state from the source.
   */
  async abortMove(nameOrId: string): Promise<SandboxRecord> {
    const record = this.get(nameOrId);
    if (record.state !== "moving" || !record.placement) {
      throw new SandError("bad_state", `the sandbox "${record.name}" is not in the "moving" state`);
    }
    const source = record.placement;
    const removed: string[] = [];
    for (const backend of this.backends.values()) {
      // The source and the destination of a move are on different backends.
      if (backend.kind === source.backend || backend.kind === record.previous?.placement.backend) continue;
      let found: PlacementInfo[];
      try {
        found = await backend.list();
      } catch (error) {
        if (error instanceof SandError) continue; // A backend that has no configuration has no placement.
        throw error;
      }
      for (const info of found) {
        if (info.sandboxId !== record.id) continue;
        await wrap(() => backend.remove(info.placement, { keepState: false, sandboxId: record.id }));
        removed.push(info.placement.ref);
      }
    }
    const info = await wrap(() => this.backend(source.backend).inspect(source));
    // A state in change (starting, stopping) or an unknown state is not a state of the record.
    const state = info && isSettled(info.state) ? info.state : "failed";
    this.save(record, state, "sandbox.move_failed", { aborted: true, removed });
    return record;
  }

  /** Delete the sandbox and its data. This cannot be undone. */
  async delete(nameOrId: string): Promise<void> {
    const { record, others } = this.resolve(nameOrId);
    // A delete cannot be undone: a name that more than one sandbox has does not select one.
    if (others.length > 0) {
      throw new SandError("conflict", `${others.length + 1} sandboxes have the name "${nameOrId}"; give the ID: ${[record, ...others].map((r) => shortId(r.id)).join(", ")}`);
    }
    if (record.previous) await this.removePrevious(record, "the delete of the sandbox");
    if (record.placement) {
      const backend = this.backend(record.placement.backend);
      const placement = record.placement;
      await wrap(() => backend.remove(placement, { keepState: false, sandboxId: record.id }));
    }
    this.emit(record, "sandbox.deleted", {});
    this.catalog.delete(record.id);
  }

  /**
   * Compare the catalog with the backends. Correct the state of each record.
   * Return the records that changed.
   */
  async reconcile(): Promise<SandboxRecord[]> {
    const changed: SandboxRecord[] = [];
    for (const record of this.catalog.list()) {
      if (!record.placement || record.state === "creating" || record.state === "moving") continue;
      if (record.previous && record.previous.expiresAt <= this.now().toISOString()) {
        if (this.backends.has(record.previous.placement.backend)) {
          await this.removePrevious(record, "its time is over");
          changed.push(record);
        }
      }
      const backend = this.backends.get(record.placement.backend);
      if (!backend) continue;
      const info = await backend.inspect(record.placement);
      if (!info) {
        if (record.state !== "failed") {
          this.save(record, "failed", "sandbox.lost", { ref: record.placement.ref });
          changed.push(record);
        }
        continue;
      }
      // A state in change (starting, stopping) or an unknown state does not change the record: the next reconcile reads it again.
      if (!isSettled(info.state)) continue;
      if (info.state !== record.state) {
        const type: SandboxEventType = `sandbox.${info.state}`;
        this.save(record, info.state, type, { source: "reconcile" });
        changed.push(record);
      }
    }
    return changed;
  }

  private backend(kind: BackendKind): Backend {
    const backend = this.backends.get(kind);
    if (!backend) throw new SandError("unsupported", `the "${kind}" backend is not available`);
    return backend;
  }

  private notMoving(nameOrId: string): void {
    const record = this.get(nameOrId);
    if (record.state === "moving") {
      throw new SandError(
        "bad_state",
        `a move of the sandbox "${record.name}" did not complete; run: sand move ${record.name} --abort`,
      );
    }
  }

  private async removePrevious(record: SandboxRecord, reason: string): Promise<void> {
    const previous = record.previous;
    if (!previous) return;
    if (previous.placement.backend === record.placement?.backend) {
      // This must not occur. A removal would also remove the data of the placement that is in control.
      throw new SandError("conflict", `the rollback copy of "${record.name}" is on the backend of the sandbox`);
    }
    const backend = this.backend(previous.placement.backend);
    await wrap(() => backend.remove(previous.placement, { keepState: false, sandboxId: record.id }));
    record.previous = null;
    this.save(record, record.state, "sandbox.rollback_discarded", { ref: previous.placement.ref, reason });
  }

  private placed(
    nameOrId: string,
    allowed: SandboxState[],
  ): { record: SandboxRecord; placement: Placement; backend: Backend } {
    const record = this.get(nameOrId);
    if (!record.placement || !allowed.includes(record.state)) {
      throw new SandError(
        "bad_state",
        `the sandbox "${record.name}" is in the "${record.state}" state; necessary: ${allowed.join(" or ")}`,
      );
    }
    return { record, placement: record.placement, backend: this.backend(record.placement.backend) };
  }

  /** Read the recipe number that the image holds. Null: the image has no number. */
  private async readImageVersion(backend: Backend, placement: Placement): Promise<number | null> {
    try {
      const result = await backend.exec(placement, { argv: ["cat", IMAGE_VERSION_PATH], timeoutMs: 20_000 });
      const value = Number.parseInt(new TextDecoder().decode(result.stdout).trim(), 10);
      return result.exitCode === 0 && Number.isInteger(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  }

  private save(
    record: SandboxRecord,
    state: SandboxState,
    type: SandboxEventType,
    data: Record<string, unknown>,
  ): void {
    record.state = state;
    record.updatedAt = this.now().toISOString();
    this.catalog.update(record);
    this.emit(record, type, data);
  }

  private emit(record: SandboxRecord, type: SandboxEventType, data: Record<string, unknown>): void {
    this.catalog.appendEvent(record.id, this.now().toISOString(), type, data);
  }
}

/** The short form of a sandbox ID for people: the first 8 characters after "sbx_". A unique start selects the sandbox. */
export function shortId(id: string): string {
  return id.replace(/^sbx_/, "").slice(0, 8);
}

export function newSandboxId(): string {
  return `sbx_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asBackendError(error: unknown): SandError {
  if (error instanceof SandError) return error;
  return new SandError("backend", messageOf(error), { cause: error });
}

async function wrap<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw asBackendError(error);
  }
}
