/**
 * A release: one built `sand` program for each target, and a manifest.
 * The build script writes them, the control plane serves them, and `sand update` reads them.
 */

/** The format number of the manifest. */
export const RELEASE_SCHEMA = 1;

/** The systems that a release has a program for. Each name is a Bun target without "bun-". */
export const RELEASE_TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "windows-x64"] as const;
export type ReleaseTarget = (typeof RELEASE_TARGETS)[number];

export const MANIFEST_FILE = "manifest.json";

export interface ReleaseProgram {
  /** The file name in the release folder. */
  file: string;
  /** Hexadecimal, lower case. */
  sha256: string;
  /** In bytes. */
  size: number;
}

export interface ReleaseManifest {
  schema: number;
  version: string;
  /** The Git commit of the build. Null: not known. */
  commit: string | null;
  builtAt: string;
  targets: Partial<Record<ReleaseTarget, ReleaseProgram>>;
  /**
   * The chat bridge (`sand-bridge`, linux-x64) of this release. A sandbox downloads it at each bridge start
   * (docs/sandbox-updates-and-names.md, part 1). Not there: an older release; sandboxes use the bridge of their image.
   */
  bridge?: BridgeProgram;
}

/** The file name of OMP in the tool store. */
export const OMP_FILE = "omp-linux-x64";

/**
 * The vetted OMP of this version of sand: the control plane gives it to sandboxes
 * (docs/sandbox-updates-and-names.md, slice 6). A change here updates OMP in running sandboxes at their next safe
 * point, with no new image recipe. The deploy uploads each pinned version one time to the tool store
 * (`toolPath`) and checks the SHA-256; later deploys use the copy there. The OMP of the image
 * (images/base/Dockerfile, OMP_VERSION) is the fallback.
 */
export const OMP_RELEASE = {
  version: "18.22.2",
  sha256: "80a692c5adb9c71124bb11e77bd7edb3cf8fbbab6980db3206dcb6a4cb2905b5",
} as const;

/**
 * The folder of a vetted tool in the release store: `tools/<tool>/<version>`. One upload for each version; it is
 * not part of a release, thus each release of sand does not copy it again.
 */
export function toolPath(tool: "omp", version: string): string {
  return `tools/${tool}/${version}`;
}

/** The download address of an OMP release for linux-x64 (the source of the one upload). */
export function ompReleaseUrl(version: string): string {
  return `https://github.com/can1357/oh-my-pi/releases/download/v${version}/omp-linux-x64`;
}

/** The bridge of a release. It works on each image recipe from `minImage`. */
export interface BridgeProgram extends ReleaseProgram {
  minImage: number;
  /**
   * The same bridge as a JavaScript bundle (`sand-bridge.js`, about 0.1 MB) for the Bun of the image, from recipe
   * `minImage` (BRIDGE_BUNDLE_MIN_IMAGE). The compiled program has its own Bun (about 100 MB): a sandbox downloads
   * the bundle when its image can run it. Not there: an older release.
   */
  bundle?: ReleaseProgram & { minImage: number };
}

/** The file name of the bridge in a release folder. */
export const BRIDGE_FILE = "sand-bridge-linux-x64";

/**
 * The oldest image recipe that the bridge of this source works on: the image scripts and paths it uses
 * (sand-workdir, /etc/sand-image, /state/sand). Increase it when the bridge needs a newer image.
 */
export const BRIDGE_MIN_IMAGE = 17;

/** The file name of the bridge bundle in a release folder. */
export const BRIDGE_BUNDLE_FILE = "sand-bridge.js";

/** The oldest image recipe whose Bun (/usr/local/bin/bun) is 1.4.5, the Bun of the release build. */
export const BRIDGE_BUNDLE_MIN_IMAGE = 45;

export function isReleaseTarget(text: string): text is ReleaseTarget {
  return (RELEASE_TARGETS as readonly string[]).includes(text);
}

/** The file name of the program for a target in a release folder. */
export function releaseFile(target: ReleaseTarget): string {
  return `sand-${target}${target.startsWith("windows") ? ".exe" : ""}`;
}

/** The target of this computer. Null: no release has a program for it. */
export function currentTarget(platform: string = process.platform, arch: string = process.arch): ReleaseTarget | null {
  const system = platform === "win32" ? "windows" : platform;
  const target = `${system}-${arch}`;
  return isReleaseTarget(target) ? target : null;
}
