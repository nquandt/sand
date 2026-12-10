import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandError } from "../src/contract/types.ts";
import { sendDelivery } from "../src/cli/send-delivery.ts";
import { commandHelp } from "../src/cli/docs.ts";
import { usage } from "../src/cli/usage.ts";

const mainPath = join(import.meta.dir, "..", "src", "cli", "main.ts");
const home = mkdtempSync(join(tmpdir(), "sand-cli-send-delivery-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function sand(...args: string[]) {
  const child = Bun.spawn([process.execPath, mainPath, ...args], {
    env: { ...process.env, SAND_HOME: home, SAND_BACKEND: "fake", SAND_AZURE_SUBSCRIPTION: "", SAND_AZURE_RESOURCE_GROUP: "", SAND_AZURE_GROUP: "", SAND_AZURE_REGION: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

test("sendDelivery: queue by default, --steer, --interrupt; the two exclude each other", () => {
  expect(sendDelivery({})).toBe("queue");
  expect(sendDelivery({ steer: false, interrupt: false })).toBe("queue");
  expect(sendDelivery({ steer: true })).toBe("steer");
  expect(sendDelivery({ interrupt: true })).toBe("interrupt");
  expect(() => sendDelivery({ steer: true, interrupt: true })).toThrow(SandError);
  expect(() => sendDelivery({ steer: true, interrupt: true })).toThrow("--steer and --interrupt exclude each other");
});

test("sand send --steer --interrupt exits 2", async () => {
  const result = await sand("send", "demo", "hello", "--steer", "--interrupt");
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain("sand: invalid: --steer and --interrupt exclude each other");
});

test("sand send --steer and --interrupt need the chat session", async () => {
  expect((await sand("new", "demo", "--backend", "fake")).exitCode).toBe(0);
  for (const flag of ["--steer", "--interrupt"]) {
    const result = await sand("send", "demo", "hello", flag);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(`sand: invalid: ${flag} needs the chat session`);
  }
}, 30_000);

test("send --help names --steer and --interrupt", () => {
  const help = commandHelp(usage({ version: "0.0.0", defaultImage: "image", harnesses: ["omp"] }), "send")!;
  expect(help).toContain("--steer");
  expect(help).toContain("--interrupt");
});
