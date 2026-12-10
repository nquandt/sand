import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultModel, isOldClaudeModel } from "../src/contract/models.ts";
import { setDefaultModels } from "../src/client/config.ts";

test("a Claude model before the 5 family is old; the 5 family and other models are not", () => {
  for (const id of [
    "anthropic/claude-sonnet-4-5", "anthropic/claude-opus-4-1", "anthropic/claude-haiku-4-5-20251001",
    "github-copilot/claude-haiku-4.5", "github-copilot/claude-sonnet-4", "anthropic/claude-3-5-sonnet-latest",
    "anthropic/claude-3.7-sonnet", "claude-opus-4",
    // Ids with two prefixes, as OMP reported them on the POC (2026-12-01).
    "anthropic/anthropic/claude-haiku-4-5", "anthropic/anthropic/claude-opus-4-8", "anthropic/anthropic/claude-sonnet-4-5-20250929",
    "anthropic/github-copilot/claude-haiku-4.5",
  ]) expect(isOldClaudeModel(id)).toBe(true);
  for (const id of [
    "anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5", "github-copilot/claude-haiku-5.5",
    "anthropic/claude-fable-5-2", "github-copilot/gpt-6-luna", "github-copilot/gpt-4.1", "anthropic/claude-opus",
    "anthropic/anthropic/claude-haiku-5-5", "anthropic/github-copilot/claude-opus-5.5", "anthropic/github-copilot/gpt-6-luna",
  ]) expect(isOldClaudeModel(id)).toBe(false);
});

test("the default order is GPT Luna, Haiku 5.5, Sonnet 5.5, GPT Sol, Opus 5.5", () => {
  const all = ["github-copilot/claude-opus-5.5", "github-copilot/gpt-6-sol", "github-copilot/claude-sonnet-5.5", "github-copilot/claude-haiku-5.5", "github-copilot/gpt-6-luna"];
  const order: string[] = [];
  let left = [...all];
  while (left.length > 0) {
    const next = defaultModel(left)!;
    order.push(next);
    left = left.filter((id) => id !== next);
  }
  expect(order).toEqual(["github-copilot/gpt-6-luna", "github-copilot/claude-haiku-5.5", "github-copilot/claude-sonnet-5.5", "github-copilot/gpt-6-sol", "github-copilot/claude-opus-5.5"]);
  expect(defaultModel(["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"])).toBe("anthropic/claude-haiku-5-5");
});

test("the default is never an old Claude model while a current model is available", () => {
  // The fallback patterns /^claude-haiku/ and the first model must skip the old models, from any provider.
  expect(defaultModel(["anthropic/claude-haiku-4-5", "openrouter/mistral-large"])).toBe("openrouter/mistral-large");
  expect(defaultModel(["anthropic/anthropic/claude-haiku-4-5", "anthropic/anthropic/claude-haiku-5-5"])).toBe("anthropic/anthropic/claude-haiku-5-5");
  expect(defaultModel(["litellm/claude-sonnet-4-5", "litellm/claude-sonnet-5"])).toBe("litellm/claude-sonnet-5");
  // Only old models: a chat with an old model is better than no chat.
  expect(defaultModel(["anthropic/claude-haiku-4-5"])).toBe("anthropic/claude-haiku-4-5");
  // The operator list wins, also with an old model (an explicit choice).
  expect(defaultModel(["anthropic/claude-haiku-4-5", "github-copilot/gpt-6-luna"], ["anthropic/claude-haiku-4-5"])).toBe("anthropic/claude-haiku-4-5");
  expect(defaultModel([])).toBeNull();
});

test("the default matches the model part after the last \"/\" and prefers the id with fewer prefixes", () => {
  expect(defaultModel(["anthropic/github-copilot/gpt-6-luna", "github-copilot/claude-haiku-5.5"])).toBe("anthropic/github-copilot/gpt-6-luna");
  expect(defaultModel(["anthropic/github-copilot/gpt-6-luna", "github-copilot/gpt-6-luna"])).toBe("github-copilot/gpt-6-luna");
  expect(defaultModel(["openrouter/x-ai/grok-4.7", "openrouter/anthropic/claude-haiku-5-5"])).toBe("openrouter/anthropic/claude-haiku-5-5");
});

test("sand config models accepts an old Claude model (an explicit choice)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sand-old-models-"));
  try {
    expect(setDefaultModels(dir, ["anthropic/claude-sonnet-4-5"]).omp?.defaultModels).toEqual(["anthropic/claude-sonnet-4-5"]);
    expect(setDefaultModels(dir, ["anthropic/claude-sonnet-5-5"]).omp?.defaultModels).toEqual(["anthropic/claude-sonnet-5-5"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
