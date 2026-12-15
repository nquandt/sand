import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildkitMirror, localBuildCommand, missingImageMessage, pinRecipe, serviceImageTag, writeBaseContext } from "../scripts/images.ts";
import { IMAGE_VERSION } from "../src/version.ts";
import { BUILDKIT_DIGEST, BUILDKIT_IMAGE, builderImages } from "../src/docker-broker/builder.ts";

test("serviceImageTag: the version for the release tag, else the commit", () => {
  const base = { version: "0.24.0", commit: "abc1234" };
  expect(serviceImageTag({ ...base, tagsAtHead: ["v0.24.0"] })).toBe("0.24.0");
  expect(serviceImageTag({ ...base, tagsAtHead: [""], refType: "tag", refName: "v0.24.0" })).toBe("0.24.0");
  expect(serviceImageTag({ ...base, tagsAtHead: ["v0.23.1"] })).toBe("abc1234");
  expect(serviceImageTag({ ...base, tagsAtHead: [], refType: "branch", refName: "v0.24.0" })).toBe("abc1234");
});

test("localBuildCommand: buildx for linux/amd64, one manifest (no attestations), pushed", () => {
  expect(localBuildCommand({ image: "r.azurecr.io/sand-control:1.0.0", file: "images/control/Dockerfile", context: "." })).toEqual([
    "docker", "buildx", "build", "--platform", "linux/amd64", "--provenance=false", "--sbom=false",
    "--file", "images/control/Dockerfile", "--tag", "r.azurecr.io/sand-control:1.0.0", "--push", ".",
  ]);
  expect(localBuildCommand({ image: "r.azurecr.io/iroh-relay:1.6.0-x", context: "/tmp/c" })).not.toContain("--file");
});

test("missingImageMessage names both ways to get the image", () => {
  const text = missingImageMessage("r.azurecr.io/sand-control:1.0.0");
  expect(text).toContain("deploy-poc");
  expect(text).toContain("--build local");
});

test("buildkitMirror: the copy in the registry has the digest of Docker Hub, and the broker falls back to Docker Hub", () => {
  const mirror = buildkitMirror("ghcr.io/nquandt");
  expect(mirror.tagged).toBe("ghcr.io/nquandt/moby/buildkit:v0.35.2-rootless");
  expect(mirror.pinned).toBe(`ghcr.io/nquandt/moby/buildkit@${BUILDKIT_DIGEST}`);
  expect(mirror.source).toBe(`docker.io/${BUILDKIT_IMAGE}`);
  expect(builderImages(mirror.pinned)).toEqual([mirror.pinned, BUILDKIT_IMAGE]);
});

test("pinRecipe: the recipe is the default of ARG SAND_IMAGE_VERSION; a Dockerfile with no such line is refused", () => {
  expect(pinRecipe("FROM x\nARG SAND_IMAGE_VERSION=0\nRUN y\n", 45)).toBe("FROM x\nARG SAND_IMAGE_VERSION=45\nRUN y\n");
  expect(pinRecipe("ARG SAND_IMAGE_VERSION=45\r\n", 45)).toBe("ARG SAND_IMAGE_VERSION=45\n");
  expect(() => pinRecipe("FROM x\nARG OTHER=1\n", 45)).toThrow("SAND_IMAGE_VERSION");
});

test("writeBaseContext: the committed files, with the Dockerfile of images/base at the root and the recipe pinned", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sand-base-test-"));
  try {
    await writeBaseContext(dir);
    const dockerfile = readFileSync(join(dir, "Dockerfile"), "utf8");
    expect(dockerfile).toContain(`ARG SAND_IMAGE_VERSION=${IMAGE_VERSION}\n`);
    expect(dockerfile).toBe(pinRecipe(readFileSync(join(dir, "images", "base", "Dockerfile"), "utf8"), IMAGE_VERSION));
    for (const file of ["link/Cargo.lock", "src/bridge/main.ts", "bun.lock", ".dockerignore"]) expect(readFileSync(join(dir, file)).length).toBeGreaterThan(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
