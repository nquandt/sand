import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearSessionPrompt, lastSessionPrompt, latestUserPromptId, rememberSessionPrompt } from "../src/client/session-prompt.ts";

const homes: string[] = [];
const home = () => {
  const path = mkdtempSync(join(tmpdir(), "sand-session-prompt-"));
  homes.push(path);
  return path;
};

afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});

test("prompt state is stored per sandbox without clobbering another sandbox", () => {
  const root = home();
  const first = { sandboxId: "sbx_one", sessionId: "ses_one", promptId: "prm_one" };
  const second = { sandboxId: "sbx_two", sessionId: "ses_two", promptId: "prm_two" };
  rememberSessionPrompt(root, first);
  rememberSessionPrompt(root, second);
  expect(lastSessionPrompt(root, first.sandboxId)).toEqual(first);
  expect(lastSessionPrompt(root, second.sandboxId)).toEqual(second);
  expect(readdirSync(join(root, "session-prompts")).sort()).toEqual(["sbx_one.json", "sbx_two.json"]);
  expect(readdirSync(join(root, "session-prompts")).some((file) => file.endsWith(".tmp"))).toBe(false);
  clearSessionPrompt(root, first.sandboxId);
  expect(lastSessionPrompt(root, first.sandboxId)).toBeNull();
  expect(lastSessionPrompt(root, second.sandboxId)).toEqual(second);
});


test("the old shared prompt state migrates into per-sandbox files on first read", () => {
  const root = home();
  const first = { sandboxId: "sbx_one", sessionId: "ses_one", promptId: "prm_one" };
  const second = { sandboxId: "sbx_two", sessionId: "ses_two", promptId: "prm_two" };
  writeFileSync(join(root, "session-prompts.json"), JSON.stringify({ [first.sandboxId]: first, [second.sandboxId]: second }));
  expect(lastSessionPrompt(root, first.sandboxId)).toEqual(first);
  expect(lastSessionPrompt(root, second.sandboxId)).toEqual(second);
  expect(readdirSync(join(root, "session-prompts")).sort()).toEqual(["sbx_one.json", "sbx_two.json"]);
});
test("a corrupt prompt state reports the affected sandbox instead of falling back", () => {
  const root = home();
  const dir = join(root, "session-prompts");
  const file = join(dir, "sbx_bad.json");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, "{broken");
  expect(() => lastSessionPrompt(root, "sbx_bad")).toThrow(/saved prompt state for sandbox "sbx_bad" is corrupt/);
});

test("sand wait and result recover an API-created first prompt from the transcript after sandbox adoption", () => {
  expect(latestUserPromptId([
    { kind: "notice" },
    { kind: "user_message", promptId: "prompt-created-by-planner" },
    { kind: "assistant_message" },
    { kind: "user_message", promptId: "newest-prompt" },
  ])).toBe("newest-prompt");
  expect(latestUserPromptId([{ kind: "notice" }])).toBeNull();
});
