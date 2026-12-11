/**
 * `sand show <name>`: the local record of the sandbox as JSON. A cloud sandbox with a control plane also gets
 * `dockerHost`: the Docker host of the sandbox on the control plane (`cloud.dockerHost` of its record), with the disk
 * image it runs (`image`, kept since 0.31.0; null for a Docker host made before). `dockerHost` is null when the sandbox
 * has no Docker host now (none made yet, or removed). A local sandbox, or no control plane: no `dockerHost` key.
 */
import type { CloudSandbox } from "../client/control.ts";
import type { SandboxRecord } from "../contract/types.ts";

export interface ShownDockerHost {
  /** The reference of the Docker host sandbox in the backend. */
  ref: string;
  /** The disk image of the Docker host. Null: a Docker host made before 0.31.0 (the record has no image). */
  image: string | null;
  createdAt: string | null;
}

export type ShownSandbox = SandboxRecord & { dockerHost?: ShownDockerHost | null };

/** The Docker host part of a sandbox of the control plane. Null: it has none now. */
export function dockerHostOf(sandbox: Pick<CloudSandbox, "cloud">): ShownDockerHost | null {
  const host = sandbox.cloud?.dockerHost;
  if (!host?.ref) return null;
  return { ref: host.ref, image: host.image ?? null, createdAt: host.createdAt ?? null };
}

/** True: the record is of a sandbox that the control plane places (a cloud sandbox). */
export function isCloudRecord(record: SandboxRecord): boolean {
  return record.placement?.backend === "azure";
}

/**
 * The output of `sand show`. `cloud`: the sandbox on the control plane (undefined: not asked, a local sandbox or no
 * control plane, or the control plane did not answer; then no `dockerHost` key).
 */
export function showView(record: SandboxRecord, cloud?: Pick<CloudSandbox, "cloud">): ShownSandbox {
  return cloud === undefined ? record : { ...record, dockerHost: dockerHostOf(cloud) };
}
