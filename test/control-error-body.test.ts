import { afterAll, expect, test } from "bun:test";
import { ControlClient } from "../src/client/control.ts";

// Issue #81: a refusal with a body of JSON null gave "TypeError: null is not an object (evaluating 'value.error')".
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("null", { status: 502, headers: { "content-type": "application/json" } }) });
afterAll(() => void server.stop(true));

test("a refusal with a body of JSON null gives the HTTP status, not a TypeError", async () => {
  process.env.SAND_CONTROL_TOKEN = "alice";
  const client = new ControlClient({ url: `http://127.0.0.1:${server.port}`, clientId: "client" });
  const error = await client.sandboxes().then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).name).not.toBe("TypeError");
  expect((error as Error).message).toContain("502");
});
