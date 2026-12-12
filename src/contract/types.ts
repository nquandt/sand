/**
 * The sandbox contract.
 *
 * These types are the public API of the primitive. The CLI uses them now.
 * A control plane service will expose the same types later. Do not add
 * concepts of one client (for example a planner service) to this file.
 */
import type { FeedSelection } from "./feeds.ts";

/** Stable identifier of a sandbox. It does not change when the sandbox moves. */
export type SandboxId = string;

export type BackendKind = "fake" | "docker" | "azure";

export type SandboxState =
  | "creating"
  | "running"
  | "stopped"
  | "suspended"
  | "moving"
  | "failed";

/** Paths that are the same on all backends. */
export const WORKSPACE_DIR = "/workspace";
export const STATE_DIR = "/state";

export const DEFAULT_IMAGE = "sand-base:latest";

/**
 * The error code of a `401` on a path of the egress rules (docs/agent-identity.md, "What the egress policy holds"): the
 * egress ticket of the request is one that a change of the rules of its sandbox replaced (the same placement, no fresh
 * token, no revoke), and the policy still sends it after the grace of the change. The rules apply soon: a client tries
 * again. Every other `401` (`unauthenticated`) is final.
 */
export const EGRESS_TICKET_REPLACED = "egress_ticket_replaced";

export interface ResourceLimits {
  cpus?: number;
  memoryMb?: number;
  diskGb?: number;
}

export interface EgressPolicy {
  mode: "deny" | "allow-list" | "open";
  allowHosts: string[];
}

/** What the caller asks for. */
export interface SandboxSpec {
  name: string;
  backend: BackendKind;
  image: string;
  /**
   * Deprecated (0.20.0): Sand has no project (ADR 0011 of the platform). A value becomes the plain label `project`,
   * with no meaning to Sand. Use `labels`.
   */
  project?: string;
  /** Harness adapter name. No harness = a plain dev environment. */
  harness?: string;
  /** The name of the agent identity of the sandbox (see docs/agent-identity.md). It is fixed for the life of the sandbox. */
  identity?: string;
  /**
   * (Preview.) "outside": the sandbox holds no sandbox token. A proxy outside the sandbox adds
   * the token to its requests (see docs/agent-identity.md). It is fixed for the placement.
   * Not there: "inside". A cloud sandbox of the control plane has the credentials outside always.
   */
  credentials?: "outside" | "inside";
  env?: Record<string, string>;
  limits?: ResourceLimits;
  egress?: EgressPolicy;
  /**
   * Opaque labels of the sandbox (docs/control-plane.md, "Sandbox labels"): the rules of session labels. Sand stores,
   * shows and filters them, and never interprets them. The backend gets them on the placement too.
   */
  labels?: Record<string, string>;
  /**
   * The feed selection (docs/package-feeds.md, section 5.2): the profile's `feeds`, `--feed`, and `--no-default-feeds`.
   * The control plane keeps it and makes the effective set. Not there: the defaults of the catalog.
   */
  feeds?: FeedSelection;
}

/**
 * One concrete instance of a sandbox on one backend.
 * A sandbox has at most one writable placement. The generation number
 * increases by one on each move, and an old generation must not write.
 */
export interface Placement {
  backend: BackendKind;
  /** Backend-specific reference (container ID, Azure sandbox ID). */
  ref: string;
  generation: number;
}

/**
 * The placement that a sandbox had before its last move. It is stopped and it
 * keeps its data, thus a rollback can use it. It is always on a different
 * backend than the placement that the sandbox has now.
 */
export interface RollbackCopy {
  placement: Placement;
  /** The image that the sandbox had on that backend. */
  image: string;
  /** The recipe number of that image. Not there: a copy from an older `sand`. */
  imageVersion?: number | null;
  /** After this time, `reconcile` removes the copy. */
  expiresAt: string;
}

/** The local Git checkout that a workspace copy came from. */
export interface WorkspaceOrigin {
  /** The folder of the repository in the sandbox, for example /workspace/api. */
  dir: string;
  hostPath: string;
  branch: string | null;
  baseCommit: string;
  remoteUrl: string | null;
}

export interface SandboxRecord {
  id: SandboxId;
  /** A name for people. Many sandboxes can have one name (0.20.0); the ID is the identity. */
  name: string;
  /** Deprecated (0.20.0): see `SandboxSpec.project`. A new record has null; the label `project` has the value. */
  project: string | null;
  spec: SandboxSpec;
  state: SandboxState;
  placement: Placement | null;
  generation: number;
  /** The rollback copy of the last move, or null. */
  previous: RollbackCopy | null;
  /**
   * The recipe number of the image that the placement runs (see IMAGE_VERSION).
   * Null: not known, or the image is not a sand base image.
   */
  imageVersion: number | null;
  /**
   * The address of the control plane that gave this sandbox its sandbox token.
   * Null: the sandbox has no model access and no Git access from sand.
   */
  gateway: string | null;
  /** The repositories that came from local checkouts. Each one has its own folder. */
  workspaces: WorkspaceOrigin[];
  createdAt: string;
  updatedAt: string;
}

export interface ExecRequest {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: Uint8Array;
  timeoutMs?: number;
}

export interface ExecResult {
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

export type SandboxEventType =
  | "sandbox.creating"
  | "sandbox.running"
  | "sandbox.stopped"
  | "sandbox.suspended"
  | "sandbox.failed"
  | "sandbox.deleted"
  | "sandbox.moving"
  | "sandbox.moved"
  | "sandbox.move_failed"
  | "sandbox.rolled_back"
  | "sandbox.rollback_discarded"
  | "sandbox.lost";

export interface SandboxEvent {
  seq: number;
  sandboxId: SandboxId;
  time: string;
  type: SandboxEventType;
  data: Record<string, unknown>;
}

export type SandErrorCode =
  | "not_found"
  | "conflict"
  | "invalid"
  | "bad_state"
  | "unsupported"
  | "backend";

export class SandError extends Error {
  constructor(
    readonly code: SandErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SandError";
  }
}

export const NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

export function validateSpec(spec: SandboxSpec): void {
  if (!NAME_PATTERN.test(spec.name)) {
    throw new SandError(
      "invalid",
      `invalid name "${spec.name}": use a-z, 0-9 and "-", start with a letter, 40 characters maximum`,
    );
  }
  if (!spec.image) throw new SandError("invalid", "the image is empty");
  if (spec.credentials !== undefined && spec.credentials !== "outside" && spec.credentials !== "inside") {
    throw new SandError("invalid", `invalid credentials "${spec.credentials}": use "outside" or "inside"`);
  }
  if (spec.limits) {
    for (const [key, value] of Object.entries(spec.limits)) {
      if (value !== undefined && !(value > 0)) {
        throw new SandError("invalid", `limit "${key}" must be more than 0`);
      }
    }
  }
}

/**
 * E8a: the bridge feature of a park (`hello.features`). Here, not in session.ts: the bridge of the image has no zod.
 * `park.2`: the stop of omp for the park keeps the requests open. A bridge with `park` (0.33.0, recipe 39) let omp
 * cancel them as it stopped, and the control plane then resumed the prompt with no answer: it is never parked.
 */
export const BRIDGE_FEATURE_PARK = "park.2";
