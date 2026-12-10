import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chooseModel,
  configPath,
  parseModel,
  readConfig,
  setDefaultModels,
} from "../src/client/config.ts";

const home = () => mkdtempSync(join(tmpdir(), "sand-config-"));

test("a home folder with no file gives an empty configuration", () => {
  expect(readConfig(home())).toEqual({});
});

test("setDefaultModels writes the list and keeps the sequence", () => {
  const dir = home();
  setDefaultModels(dir, ["github-copilot/gpt-6-luna:low", "anthropic/claude-opus-5-5"]);
  expect(readConfig(dir).omp?.defaultModels).toEqual([
    "github-copilot/gpt-6-luna:low",
    "anthropic/claude-opus-5-5",
  ]);
});

test("one provider can have only one default model", () => {
  expect(() => setDefaultModels(home(), ["a/x", "a/y"])).toThrow(/more than one/);
});

test("an entry with no provider is rejected", () => {
  expect(() => parseModel("gpt-6-luna")).toThrow(/provider\/model/);
  expect(() => parseModel("/x")).toThrow();
  expect(() => parseModel("a/")).toThrow();
  expect(parseModel("openrouter/vendor/model")).toEqual({
    provider: "openrouter",
    model: "vendor/model",
  });
});

test("a file with incorrect JSON gives a clear error", () => {
  const dir = home();
  writeFileSync(configPath(dir), "{ not json");
  expect(() => readConfig(dir)).toThrow(/not correct JSON/);
});

test("chooseModel uses the first entry whose provider has a login", () => {
  const config = { omp: { defaultModels: ["anthropic/opus", "github-copilot/luna"] } };
  expect(chooseModel(config, ["github-copilot"])).toBe("github-copilot/luna");
  expect(chooseModel(config, ["github-copilot", "anthropic"])).toBe("anthropic/opus");
  expect(chooseModel(config, [])).toBeNull();
  expect(chooseModel({}, ["anthropic"])).toBeNull();
});

