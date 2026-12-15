import manifest from "../package.json";

/** The version of the `sand` CLI and of the control plane. One repository, one number. */
export const VERSION: string = manifest.version;

/**
 * The number of the base image recipe (images/base). Increase it by one when
 * the recipe changes something that the CLI or the service relies on.
 * The image holds the number in the file IMAGE_VERSION_PATH.
 */
export const IMAGE_VERSION = 41;
export const IMAGE_VERSION_PATH = "/etc/sand-image";
/** The first image recipe with a bridge that restores a session (docs/session-state.md, section 5). A move needs it. */
export const RESTORE_IMAGE_VERSION = 15;

/** The number of the "/v1" contract. A change that breaks a client gets a new path ("/v2"). */
export const API_VERSION = 1;

/**
 * What this version needs from the other products (platform ADR 0008, README "Compatibility"): the lowest version and
 * the API version. Switchboard is needed only when the profile has an MCP gateway.
 */
export const REQUIRES: Record<string, { version: string; api: number }> = {
  switchboard: { version: ">=0.7.0", api: 1 },
};

/** Capabilities that API callers may check in `GET /v1/version`. */
export const FEATURES = ["mcp-tool-enforcement"] as const;

/** The format number of config.json. */
export const CONFIG_SCHEMA = 1;

/** The request header in which a client gives its name and version: "sand/0.1.0". */
export const CLIENT_HEADER = "x-sand-client";
/** The response header in which the control plane gives its version. */
export const SERVICE_HEADER = "x-sand-version";

/**
 * True: the two versions have the same "major.minor". The CLI and the control plane must have the same release line:
 * sand is at POC level, and a release can break the API between them. The patch number can be different.
 */
export function sameRelease(a: string, b: string): boolean {
  const line = (text: string) => (text.split("-")[0] ?? "").split(".").slice(0, 2).map((part) => Number.parseInt(part, 10) || 0).join(".");
  return line(a) === line(b);
}

/** Compare two versions "major.minor.patch". Negative: a is older than b. Text after "-" has no effect. */
export function compareVersions(a: string, b: string): number {
  const parts = (text: string) => (text.split("-")[0] ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index++) {
    const difference = (x[index] ?? 0) - (y[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Get the version from the value of the client header. Null: the value is not from a `sand` CLI. */
export function clientVersion(header: string | null): string | null {
  const match = /^sand\/(\d+\.\d+\.\d+(?:-[\w.]+)?)$/.exec(header ?? "");
  return match?.[1] ?? null;
}
