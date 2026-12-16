import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerBackend, dockerCommandLabel } from "../src/backends/docker.ts";

// A Docker engine that does not answer must give an error, not a wait with no end.
// The fake Docker client is a shell script, so the test runs on Linux and macOS only.
const dir = mkdtempSync(join(tmpdir(), "sand-docker-timeout-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test.skipIf(process.platform === "win32")("a Docker command that hangs fails after the limit", async () => {
  const fake = join(dir, "docker");
  writeFileSync(fake, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(fake, 0o755);
  const backend = new DockerBackend({ docker: fake, commandTimeoutMs: 300 });
  // The message comes only from the limit of the backend (the fake sleeps 30 s and the test limit is 5 s): no clock here.
  await expect(backend.list()).rejects.toThrow(/docker ps did not complete in 300 ms/);
});

test("a timeout error names the exec container and program, never more arguments", () => {
  expect(dockerCommandLabel(["ps", "--all"])).toBe("docker ps");
  expect(dockerCommandLabel(["exec", "proxy-1", "cat", "/proxy/egress"])).toBe("docker exec proxy-1 cat");
  expect(dockerCommandLabel(["exec", "--interactive", "--user", "root", "box-1", "sh", "-c", "cat > /x"])).toBe("docker exec box-1 sh");
});
