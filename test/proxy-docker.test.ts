import { describe, expect, test } from "bun:test";
import { DockerBackend, dockerKey, proxyNames, proxyVolumeName } from "../src/backends/docker.ts";

/**
 * The life cycle of the proxy container of a Docker sandbox with the credentials outside.
 * The test needs an image with Bun and the proxy (images/base, recipe 4 or later), for example:
 *   SAND_TEST_PROXY_IMAGE=sand-base:latest bun test test/proxy-docker.test.ts
 */
const IMAGE = process.env.SAND_TEST_PROXY_IMAGE;

function docker(...args: string[]): { code: number; out: string } {
  const result = Bun.spawnSync(["docker", ...args]);
  return { code: result.exitCode, out: result.stdout.toString().trim() };
}

if (!IMAGE) {
  describe("docker proxy life cycle", () => {
    test.skip("set SAND_TEST_PROXY_IMAGE to an image with the proxy", () => {});
  });
} else {
  describe("docker proxy life cycle", () => {
    test("the proxy volume has the labels of the sandbox, a repair makes a new proxy, and the delete removes all", async () => {
      const backend = new DockerBackend();
      const sandboxId = `sbx_pt${Date.now().toString(36)}`;
      const name = `pt${Date.now().toString(36)}`;
      const names = proxyNames(dockerKey(name, sandboxId), 1);
      const volume = proxyVolumeName(sandboxId, 1);
      const spec = { name, backend: "docker" as const, image: IMAGE, credentials: "outside" as const };
      const byLabel = (kind: "volume" | "network") =>
        docker(kind, "ls", "--quiet", "--filter", `label=sand.proxy.sandbox=${sandboxId}`).out.split(/\s+/).filter(Boolean);

      // A network with the name of the proxy network that is not of this sandbox: the create refuses it.
      docker("network", "create", names.network);
      try {
        await expect(backend.create({ sandboxId, generation: 1, spec })).rejects.toThrow("is not of this sandbox");
      } finally {
        docker("network", "rm", names.network);
      }

      const placement = await backend.create({ sandboxId, generation: 1, spec });
      try {
        expect(docker("volume", "inspect", "--format", "{{index .Labels \"sand.proxy.sandbox\"}}", volume).out).toBe(sandboxId);
        // The sandbox cannot make raw packets.
        expect(docker("inspect", "--format", "{{json .HostConfig.CapDrop}}", placement.ref).out).toContain("NET_RAW");

        // The rules with a token go into the volume.
        const rules = [{ host: "control.test", path: "/gateway/*", headers: { authorization: "Bearer sbt_lifecycle" } }];
        await backend.setLocalRules(placement, rules, "https://control.test");
        expect(await backend.requestRules.held!(placement)).toBe("sbt_lifecycle");

        // The proxy container goes away with no sand command. The next write repairs it, with no old token.
        expect(docker("rm", "--force", names.container).code).toBe(0);
        expect(await backend.requestRules.held!(placement)).toBeNull();
        expect(docker("inspect", "--format", "{{.State.Running}}", names.container).out).toBe("true");
        expect(byLabel("volume")).toHaveLength(1);
        const kept = docker("run", "--rm", "--volume", `${volume}:/p`, IMAGE, "sh", "-c", "cat /p/rules.json 2>/dev/null || true").out;
        expect(kept).not.toContain("sbt_lifecycle");
        // The sandbox trusts the new authority of the proxy.
        const ca = docker("exec", names.container, "cat", "/proxy/ca.crt").out;
        const installed = docker("exec", placement.ref, "sh", "-c", "cat /usr/local/share/ca-certificates/sand-proxy.crt 2>/dev/null").out;
        expect(installed.trim()).toBe(ca.trim());
      } finally {
        await backend.remove(placement, { keepState: false, sandboxId });
      }
      expect(docker("inspect", names.container).code).not.toBe(0);
      expect(byLabel("volume")).toHaveLength(0);
      expect(byLabel("network")).toHaveLength(0);
    }, 180_000);
  });
}
