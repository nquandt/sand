import { expect, test } from "bun:test";
import { buildkitMirror, localBuildCommand, missingImageMessage, serviceImageTag } from "../scripts/images.ts";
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
