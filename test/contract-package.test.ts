import { expect, test } from "bun:test";
import * as pkg from "@sand/contract";
import { Item, AgentRequest } from "../src/contract/session.ts";
import { ModelList, defaultModel } from "../src/contract/models.ts";
import { WORKSPACE_DIR, validateSpec } from "../src/contract/types.ts";

test("@sand/contract re-exports src/contract", () => {
  expect(pkg.Item).toBe(Item);
  expect(pkg.AgentRequest).toBe(AgentRequest);
  expect(pkg.ModelList).toBe(ModelList);
  expect(pkg.defaultModel).toBe(defaultModel);
  expect(pkg.WORKSPACE_DIR).toBe(WORKSPACE_DIR);
  expect(pkg.validateSpec).toBe(validateSpec);
});
