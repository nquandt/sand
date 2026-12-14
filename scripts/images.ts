#!/usr/bin/env bun
/**
 * The container images of the control plane: `sand-control:<tag>` (images/control/Dockerfile) and, with the Docker relay,
 * `iroh-relay:<version>-<digest>` (images/relay). They are in GitHub Container Registry (`ghcr.io/<owner>`, the public
 * packages: apps pull them with no credential). GitHub Actions builds and pushes them (.github/workflows/deploy-poc.yml,
 * job "image"), or `scripts/deploy-control.ts --build local` builds them with the local `docker buildx`.
 * No ACR Task builds an image (Task vCPU time is billed for each build).
 *
 *   bun scripts/images.ts plan --config <profile>   the names and tags for the workflow, as key=value lines
 *   bun scripts/images.ts relay-context <folder>    the build context of the relay image (the Dockerfile, the
 *                                                   supervisor and the source of tools/sand-relay); prints the tag
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUILDKIT_DIGEST, BUILDKIT_REPOSITORY, BUILDKIT_TAG } from "../src/docker-broker/builder.ts";
import { VERSION } from "../src/version.ts";
import { RELAY_VERSION } from "../tools/sand-iroh/fetch-relay.ts";
import { parseDeploymentArgs, relayImageSource, relayImageTag, RELAY_IMAGE_FILES } from "./deployment-config.ts";

const root = join(import.meta.dir, "..");

/** The repository of the service image, and the Dockerfile that builds it from the repository root. */
export const CONTROL_REPOSITORY = "sand-control";
export const CONTROL_DOCKERFILE = "images/control/Dockerfile";
export const RELAY_REPOSITORY = "iroh-relay";

/**
 * The tag of the service image (platform ADR 0008): the version when the checkout is the release tag v<version> (or the
 * workflow runs for that tag), else the short commit (a deploy of a branch from a computer).
 */
export function serviceImageTag(input: { version: string; commit: string; tagsAtHead: string[]; refType?: string; refName?: string }): string {
  const release = `v${input.version}`;
  if (input.tagsAtHead.includes(release) || (input.refType === "tag" && input.refName === release)) return input.version;
  return input.commit;
}

/** The tag of the service image for this checkout. */
export async function checkoutServiceImageTag(): Promise<string> {
  const commit = (await Bun.$`git -C ${root} rev-parse --short HEAD`.text()).trim();
  const tagsAtHead = (await Bun.$`git -C ${root} tag --points-at HEAD`.nothrow().text()).split(/\s+/);
  return serviceImageTag({ version: VERSION, commit, tagsAtHead, refType: process.env.GITHUB_REF_TYPE, refName: process.env.GITHUB_REF_NAME });
}

/** The files of the relay build context that make the relay tag (RELAY_IMAGE_FILES), from this checkout. */
function relayFiles(): Record<string, Buffer> {
  return Object.fromEntries(RELAY_IMAGE_FILES.map((file) => [file, readFileSync(join(root, relayImageSource(file)))]));
}

/** The tag of the relay image for this checkout: `<RELAY_VERSION>-<digest of its files>` (relayImageTag). */
export function checkoutRelayImageTag(): string {
  return relayImageTag(RELAY_VERSION, relayFiles());
}

/**
 * Write the build context of the relay image into `context` (an empty folder): images/relay/Dockerfile and
 * relay-supervise at the root, and the locked source of tools/sand-relay in `sand-relay/` (the Dockerfile builds it).
 * The answer is the tag. Nothing is downloaded here: the build gets the crates of Cargo.lock.
 */
export async function writeRelayContext(context: string): Promise<string> {
  const files = relayFiles();
  for (const [file, data] of Object.entries(files)) {
    const folder = dirname(join(context, file));
    if (!existsSync(folder)) mkdirSync(folder, { recursive: true });
    writeFileSync(join(context, file), data);
  }
  return relayImageTag(RELAY_VERSION, files);
}

/**
 * The command of a local build and push (`--build local`): `docker buildx` for linux/amd64, one image manifest (no
 * provenance or SBOM attestation, thus no image index: scripts/registry-cleanup.ts deletes untagged manifests).
 */
export function localBuildCommand(input: { image: string; context: string; file?: string }): string[] {
  return [
    "docker", "buildx", "build", "--platform", "linux/amd64", "--provenance=false", "--sbom=false",
    ...(input.file ? ["--file", input.file] : []), "--tag", input.image, "--push", input.context,
  ];
}

/** Build with the local docker buildx and push. The caller signed in to the registry (`docker login ghcr.io`). */
export async function localBuildPush(input: { image: string; context: string; file?: string }): Promise<void> {
  const child = Bun.spawn(localBuildCommand(input), { cwd: root, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  if ((await child.exited) !== 0) throw new Error(`the local build of ${input.image} failed (docker buildx)`);
}

/** The mirror of the pinned BuildKit image in a registry: the same digest as on Docker Hub (the broker checks it). */
export function buildkitMirror(registry: string): { tagged: string; pinned: string; source: string } {
  const repository = `${registry}/${BUILDKIT_REPOSITORY}`;
  return { tagged: `${repository}:${BUILDKIT_TAG}`, pinned: `${repository}@${BUILDKIT_DIGEST}`, source: `docker.io/${BUILDKIT_REPOSITORY}@${BUILDKIT_DIGEST}` };
}

/**
 * Copy the pinned BuildKit image to the registry (docker buildx imagetools: a copy of the manifests and layers, no
 * build, so the digest stays), then check the digest of the copy.
 */
export async function copyBuildkitImage(registry: string): Promise<void> {
  const mirror = buildkitMirror(registry);
  const copy = Bun.spawn(["docker", "buildx", "imagetools", "create", "--tag", mirror.tagged, mirror.source], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  if ((await copy.exited) !== 0) throw new Error(`the copy of ${mirror.source} to ${mirror.tagged} failed (docker buildx imagetools)`);
  const raw = Bun.spawn(["docker", "buildx", "imagetools", "inspect", "--raw", mirror.tagged], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const [bytes, code] = await Promise.all([new Response(raw.stdout).arrayBuffer(), raw.exited]);
  const digest = `sha256:${new Bun.CryptoHasher("sha256").update(new Uint8Array(bytes)).digest("hex")}`;
  if (code !== 0 || digest !== BUILDKIT_DIGEST) throw new Error(`${mirror.tagged} has the digest ${digest}, not ${BUILDKIT_DIGEST}`);
}

/** The text of a missing image: how to get it. */
export function missingImageMessage(image: string): string {
  return (
    `the image ${image} is not in the registry. The deploy does not build images. Get it one of two ways:\n` +
    `  - GitHub Actions: run the workflow deploy-poc for the tag (the job "image" builds and pushes it; a tag push runs it);\n` +
    `  - this computer, with Docker and buildx: run the deploy again with --build local (docs/deploy-new-tenant.md).`
  );
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "plan") {
    const index = rest.indexOf("--config");
    const config = index >= 0 ? rest[index + 1] : undefined;
    if (!config) throw new Error("plan needs --config <profile>");
    const { values } = parseDeploymentArgs(rest, await Bun.file(config).text());
    if (!values.registry || !values["resource-group"]) throw new Error("the profile needs registry and resourceGroup");
    const lines = {
      registry: values.registry,
      subscription: values.subscription ?? "",
      resource_group: values["resource-group"],
      app: `${values.prefix}-control`,
      control_tag: await checkoutServiceImageTag(),
      relay: values["docker-relay"] ? "true" : "false",
      relay_tag: checkoutRelayImageTag(),
      buildkit_mirror: values["buildkit-mirror"] ? "true" : "false",
      buildkit_repository: BUILDKIT_REPOSITORY,
      buildkit_tag: BUILDKIT_TAG,
      buildkit_digest: BUILDKIT_DIGEST,
    };
    for (const [key, value] of Object.entries(lines)) console.log(`${key}=${value}`);
  } else if (command === "relay-context" && rest[0]) {
    console.log(await writeRelayContext(rest[0]));
  } else {
    console.error("usage: bun scripts/images.ts plan --config <profile> | relay-context <empty folder>");
    process.exit(2);
  }
}
