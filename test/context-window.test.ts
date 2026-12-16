import { expect, test } from "bun:test";
import { catalogOverrides, contextOverrides, ompModels } from "../src/client/gateway.ts";
import { VERSION } from "../src/version.ts";
import { DEFAULT_MAX_CONTEXT_WINDOW, parseMaxContextWindow } from "../src/contract/models.ts";
import { OmpRpcUiConverter } from "../src/adapters/omp/convert.ts";

test("SAND_MAX_CONTEXT_WINDOW: the default, a number, 400k, and no limit", () => {
  expect(parseMaxContextWindow(undefined)).toBe(DEFAULT_MAX_CONTEXT_WINDOW);
  expect(parseMaxContextWindow("")).toBe(400_000);
  expect(parseMaxContextWindow("250000")).toBe(250_000);
  expect(parseMaxContextWindow("400k")).toBe(400_000);
  expect(parseMaxContextWindow("0")).toBeNull();
  expect(parseMaxContextWindow("off")).toBeNull();
  expect(() => parseMaxContextWindow("lots")).toThrow(/SAND_MAX_CONTEXT_WINDOW/);
  expect(() => parseMaxContextWindow("12")).toThrow(/SAND_MAX_CONTEXT_WINDOW/);
});

test("each catalog model gets an override with a window of the limit or less", async () => {
  const overrides = await contextOverrides("anthropic", 400_000);
  expect(overrides.length).toBeGreaterThan(0);
  for (const model of overrides) {
    expect(model.contextWindow).toBeLessThanOrEqual(400_000);
    expect(model.maxContextWindow).toBe(400_000);
  }
  expect(overrides.some((model) => model.id === "claude-sonnet-5-5")).toBe(true);
  // A model below the limit in this catalog gets an entry too: the OMP of the sandbox can give it a larger window.
  const copilot = await contextOverrides("github-copilot", 400_000);
  expect(copilot.find((model) => model.id === "gpt-6-luna")).toEqual({ id: "gpt-6-luna", contextWindow: 272_000, maxContextWindow: 400_000 });
  expect(copilot.find((model) => model.id === "gpt-6-luna-1m")).toEqual({ id: "gpt-6-luna-1m", contextWindow: 400_000, maxContextWindow: 400_000 });
  expect(await contextOverrides("anthropic", null)).toEqual([]);
  expect(await contextOverrides("no-such-provider", 400_000)).toEqual([]);
});

test("models.yml has the modelOverrides of each provider, and none with no overrides", async () => {
  const anthropic = await contextOverrides("anthropic", 400_000);
  const text = ompModels("https://control.example", "sbt_x", ["anthropic"], { anthropic });
  expect(text).toContain("    modelOverrides:\n");
  expect(text).toContain('      "claude-sonnet-5-5":\n        contextWindow: 400000\n        maxContextWindow: 400000\n');
  expect(ompModels("https://control.example", "sbt_x", ["anthropic"], { anthropic: [] })).not.toContain("modelOverrides");
  expect(ompModels("https://control.example", "sbt_x", ["anthropic"])).not.toContain("modelOverrides");
});

test("get_state gives the context size of the model, also before the first turn", () => {
  const c = new OmpRpcUiConverter();
  const before = c.push({ type: "response", id: "1", command: "get_state", success: true, data: { model: { provider: "anthropic", id: "claude-sonnet-5-5", contextWindow: 400_000 } } });
  expect(before.filter((e) => e.type === "usage")).toEqual([{ type: "usage", scope: "session", contextSize: 400_000 }]);
  const after = c.push({
    type: "response", id: "2", command: "get_state", success: true,
    data: { model: { provider: "anthropic", id: "claude-sonnet-5-5", contextWindow: 400_000 }, contextUsage: { tokens: 1234, contextWindow: 400_000 } },
  });
  expect(after.filter((e) => e.type === "usage")).toEqual([{ type: "usage", scope: "session", contextUsed: 1234, contextSize: 400_000 }]);
});

test("no overrides although a limit applies: the reason goes into models.yml, and the header names the writer", async () => {
  // A provider with no models in the catalog: the reason, not a silent empty list.
  const none = await catalogOverrides("no-such-provider", 400_000);
  expect(none.models).toEqual([]);
  expect(none.problem).toBe(`the model catalog of sand ${VERSION} has no models for no-such-provider`);
  // No limit: no overrides, and no problem.
  expect(await catalogOverrides("github-copilot", null)).toEqual({ models: [], problem: null });
  const copilot = await catalogOverrides("github-copilot", 400_000);
  expect(copilot.problem).toBeNull();
  expect(copilot.models.length).toBeGreaterThan(0);

  const text = ompModels("https://control.example", "sbt_x", ["github-copilot", "no-such-provider"], { "github-copilot": copilot.models, "no-such-provider": [] }, {
    by: "control plane",
    problems: { "no-such-provider": none.problem! },
  });
  expect(text.split("\n")[0]).toBe(`# Written by sand ${VERSION} (control plane). Do not edit: sand writes this file again.`);
  expect(text).toContain('      "gpt-6-luna":\n        contextWindow: 272000\n        maxContextWindow: 400000\n');
  expect(text).toContain(`  no-such-provider:\n    baseUrl: "https://control.example/gateway"\n    apiKey: "sbt_x"\n    transport: pi-native\n    # No modelOverrides: the model catalog of sand ${VERSION} has no models for no-such-provider. OMP uses the context windows of its own catalog.\n`);
  // No provider: still the empty map.
  expect(ompModels("https://control.example", "sbt_x", [], {}, { by: "cli" })).toBe(`# Written by sand ${VERSION} (cli). Do not edit: sand writes this file again.\nproviders: {}\n`);
});
