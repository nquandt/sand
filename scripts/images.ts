#!/usr/bin/env bun
/**
 * The container images of the control plane: `sand-control:<tag>` (images/control/Dockerfile) and, with the Docker relay,
 * `iroh-relay:<version>-<digest>` (images/relay). Also the base image of the sandboxes, `sand-base:recipe-<recipe>`
 * (images/base/Dockerfile): the deploy makes the disk image of the sandbox group from it, by digest (--base-image-ref). They are in GitHub Container Registry (`ghcr.io/<owner>`, the public
 * packages: apps pull them with no credential). GitHub Actions builds and pushes them (.github/workflows/deploy-poc.yml,
 * job "image"), or `scripts/deploy-control.ts --build local` builds them with the local `docker buildx`.
 * No ACR Task builds an image (Task vCPU time is billed for each build).
 *
 *   bun scripts/images.ts plan --config <profile>   the names and tags for the workflow, as key=value lines
 *   bun scripts/images.ts relay-context <folder>    the build context of the relay image (the Dockerfile, the
 *                                                   supervisor and the source of tools/sand-relay); prints the tag
 *   bun scripts/images.ts base-context <folder>     the build context of the base image (writeBaseContext); prints the recipe
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { BUILDKIT_DIGEST, BUILDKIT_REPOSITORY, BUILDKIT_TAG } from "../src/docker-broker/builder.ts";
import { IMAGE_VERSION, VERSION } from "../src/version.ts";
import { RELAY_VERSION } from "../tools/sand-iroh/fetch-relay.ts";
import { BASE_REPOSITORY, baseImageTags, parseDeploymentArgs, relayImageSource, relayImageTag, RELAY_IMAGE_FILES, tarExtractCall } from "./deployment-config.ts";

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
 * The Dockerfile of the base image with the recipe in `SAND_IMAGE_VERSION` (the image writes it to /etc/sand-image and
 * to its label sand.image.version). `aca sandboxgroup disk create --source` has no build arguments, so the recipe is
 * the default of the ARG; the GitHub Actions build uses the same context, thus the same image.
 */
export function pinRecipe(dockerfile: string, recipe: number): string {
  const line = /^ARG SAND_IMAGE_VERSION=\d+\r?$/m;
  if (!line.test(dockerfile)) throw new Error('images/base/Dockerfile has no line "ARG SAND_IMAGE_VERSION=<n>"');
  return dockerfile.replace(line, `ARG SAND_IMAGE_VERSION=${recipe}`);
}

/**
 * Write the build context of the base image into `dir` (an empty folder): the committed files of this checkout
 * (`git archive HEAD`, so uncommitted changes are not in the image) with images/base/Dockerfile at the root and the
 * recipe in `SAND_IMAGE_VERSION` (pinRecipe). The deploy gives it to `aca sandboxgroup disk create --source` (no
 * --base-image-ref); GitHub Actions builds it and pushes `sand-base` (deploy-poc.yml) or only builds it (ci.yml).
 */
export async function writeBaseContext(dir: string): Promise<void> {
  if ((await Bun.$`git -C ${root} status --porcelain`.text()).trim()) {
    console.warn("warning: the checkout has uncommitted changes; the base image has only the committed files (HEAD)");
  }
  const archive = `${resolve(dir)}.tar`;
  try {
    await Bun.$`git -C ${root} archive --format=tar -o ${archive} HEAD`;
    // Relative names from the parent folder: GNU tar (Git for Windows) reads "C:..." as a remote host (tarExtractCall).
    const extract = tarExtractCall(archive, resolve(dir));
    await Bun.$`${extract.args}`.cwd(extract.cwd);
  } finally {
    rmSync(archive, { force: true });
  }
  writeFileSync(join(dir, "Dockerfile"), pinRecipe(readFileSync(join(dir, "images", "base", "Dockerfile"), "utf8"), IMAGE_VERSION));
}

/**
 * The command of a local build and push (`--build local`): `docker buildx` for linux/amd64, one image manifest (no
 * provenance or SBOM attestation, thus no image index).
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
      // The base image: one image for each recipe (recipe-<recipe>), also tagged with the version.
      base_repository: BASE_REPOSITORY,
      base_recipe: String(IMAGE_VERSION),
      base_tags: baseImageTags(IMAGE_VERSION, VERSION).map((tag) => `${values.registry}/${BASE_REPOSITORY}:${tag}`).join(","),
      version: VERSION,
    };
    for (const [key, value] of Object.entries(lines)) console.log(`${key}=${value}`);
  } else if (command === "relay-context" && rest[0]) {
    console.log(await writeRelayContext(rest[0]));
  } else if (command === "base-context" && rest[0]) {
    mkdirSync(rest[0], { recursive: true });
    await writeBaseContext(rest[0]);
    console.log(IMAGE_VERSION);
  } else {
    console.error("usage: bun scripts/images.ts plan --config <profile> | relay-context <empty folder> | base-context <empty folder>");
    process.exit(2);
  }
}
