import { describe, test } from "bun:test";
import { DockerBackend } from "../src/backends/docker.ts";
import { backendConformance } from "./conformance.ts";

// The suite needs a Docker daemon that runs Linux containers.
// Set SAND_TEST_IMAGE to use an image other than alpine.
function linuxDockerIsAvailable(): boolean {
  if (process.env.SAND_TEST_DOCKER === "0") return false;
  try {
    const result = Bun.spawnSync(["docker", "info", "--format", "{{.OSType}}"], { timeout: 15_000 });
    return result.exitCode === 0 && result.stdout.toString().trim() === "linux";
  } catch {
    return false;
  }
}

if (linuxDockerIsAvailable()) {
  backendConformance("docker", {
    make: () => new DockerBackend(),
    image: process.env.SAND_TEST_IMAGE ?? "alpine:latest",
    // Starting, stopping and copying real containers takes longer than the 5 s default under load.
    timeoutMs: 60_000,
  });
} else {
  describe("backend conformance: docker", () => {
    test.skip("no Docker daemon with Linux containers", () => {});
  });
}
