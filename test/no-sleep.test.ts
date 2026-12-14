import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * A test waits for a signal, not for time (a sleep is a flaky test). A wait for a change uses `Changes` of
 * test/changes.ts, or the promise of the work itself. This check keeps new sleeps out of test/: a file can have a
 * `Bun.sleep(` only with an entry here, at most that many times, and with the reason that no signal exists.
 */
const ALLOWED: Record<string, { max: number; reason: string }> = {
  "azure-api.test.ts": { max: 2, reason: "a real child process: its output comes through a pipe that has no event for the test" },
  "azure-devops.test.ts": { max: 1, reason: "Windows keeps a file of an ended git process locked for a short time: the cleanup of the folder" },
  "bridge-docker.test.ts": { max: 1, reason: "a real Docker container (SAND_TEST_DOCKER): its state comes from the Docker CLI" },
  "chat-client.test.ts": { max: 1, reason: "to convert: the waits of the chat client on the in-process control plane" },
  "cli-wait.test.ts": { max: 1, reason: "the fake control plane holds the long poll of the real `sand wait` process for its timeout, as the server does" },
  "docker-azure.test.ts": { max: 2, reason: "a real socket and a real background shell process: no event reaches the test" },
  "docker-host-engine.test.ts": { max: 1, reason: "a real Docker engine (SAND_TEST_DOCKER): the port of the container answers when it is up" },
  "docker-relay.test.ts": { max: 1, reason: "a real listener of a child process: a connect is the only signal that it is up" },
  "fake-docker-hosts.ts": { max: 1, reason: "a socket write that the kernel did not take: Bun has no drain event for this socket" },
  "proxy.test.ts": { max: 1, reason: "a real proxy process: the race shows that the first frame comes before the upstream ends" },
  "relay-life.test.ts": { max: 3, reason: "to convert: a turn of the event loop for the injected sleep of the relay life" },
  "terminal.test.ts": { max: 1, reason: "to convert: the waits on the terminal socket" },
  "web-client.test.ts": { max: 3, reason: "to convert: the waits of the web client on the in-process control plane" },
  "web-page-activity.test.ts": { max: 5, reason: "to convert: the waits of the page activity" },
  "web-sandboxes.test.ts": { max: 1, reason: "to convert: the waits of the sandboxes page" },
  "web-signin.test.ts": { max: 2, reason: "to convert: a turn of the event loop after the start of a sign-in" },
};

function files(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "fixtures" ? [] : files(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

test("test/ has no sleep outside the allow list", () => {
  const found: Record<string, number> = {};
  for (const path of files(import.meta.dir)) {
    const name = relative(import.meta.dir, path).replaceAll("\\", "/");
    if (name === "no-sleep.test.ts") continue;
    const count = readFileSync(path, "utf8").split("Bun.sleep(").length - 1;
    if (count > 0) found[name] = count;
  }
  const over = Object.entries(found)
    .filter(([name, count]) => count > (ALLOWED[name]?.max ?? 0))
    .map(([name, count]) => `${name}: ${count} Bun.sleep( (allowed: ${ALLOWED[name]?.max ?? 0})`);
  expect(over).toEqual([]);
});
