import { expect, test } from "bun:test";
import { hasSandboxCreationNotice, waitForSandboxAdoption } from "../src/cli/adopt.ts";

test("Sand recognizes the durable create notice for a sandbox that a service made", () => {
  expect(hasSandboxCreationNotice("cli-worker", [
    { kind: "notice", text: "Making the sandbox cli-worker." },
    { kind: "user_message", text: "Implement the feature" },
  ])).toBe(true);
  expect(hasSandboxCreationNotice("other", [{ kind: "notice", text: "Making the sandbox cli-worker." }])).toBe(false);
  expect(hasSandboxCreationNotice("cli-worker", [{ kind: "notice", text: "The sandbox cli-worker was not made." }])).toBe(false);
});

test("sand wait, result, send, and delete can wait for an API-created sandbox placement", async () => {
  let known = false;
  let pendingChecks = 0;
  let adoptions = 0;
  const sleeps: number[] = [];
  await waitForSandboxAdoption({
    isKnown: () => known,
    pending: async () => {
      pendingChecks++;
      return true;
    },
    adopt: async () => {
      adoptions++;
      known = true;
    },
    sleep: async (milliseconds) => { sleeps.push(milliseconds); },
  });
  expect({ known, pendingChecks, adoptions, sleeps }).toEqual({ known: true, pendingChecks: 1, adoptions: 1, sleeps: [1_000] });
});
