import { expect, test } from "bun:test";
import { describeTool, splitToolName, toolSummary } from "../src/lib/tool-display.ts";
import { buildRows } from "../src/lib/density.ts";

test("an MCP name splits into its server and tool", () => {
  expect(splitToolName("mcp__github__get_pull_request")).toEqual({ server: "github", tool: "get_pull_request" });
  expect(splitToolName("ado__list_builds")).toEqual({ server: "ado", tool: "list_builds" });
  expect(splitToolName("bash")).toEqual({ tool: "bash" });
});

test("a stored device write (xd://) shows the device, not write", () => {
  const view = describeTool("write", { type: "write", path: "xd://mcp__default_call_tool" });
  expect(view).toMatchObject({ fullName: "mcp__default_call_tool", tool: "default_call_tool", via: "device" });
  expect(describeTool("write", { type: "write", path: "src/a.ts" })).toMatchObject({ tool: "write", detail: { type: "write" } });
});

test("a gateway call_tool shows the tool that it calls, with its arguments", () => {
  const view = describeTool("mcp__gw__call_tool", { type: "other", input: { name: "ado__get_build", arguments: { buildId: 438285 } }, output: "ok" });
  expect(view).toMatchObject({ server: "ado", tool: "get_build", via: "gateway", detail: { type: "other", input: { buildId: 438285 }, output: "ok" } });
  expect(toolSummary(view)).toBe("buildId: 438285");
  const search = describeTool("mcp__gw__tool_search", { type: "other", input: { query: "pipelines" } });
  expect(search.detail).toEqual({ type: "search", query: "pipelines" });
});

test("compact rows fold each run of steps into one row; other densities keep one row per item", () => {
  const kinds: Record<string, string> = { u: "user_message", r: "reasoning", t1: "tool_call", t2: "tool_call", a: "assistant_message", t3: "tool_call", d: "todo" };
  const ids = Object.keys(kinds);
  const kindOf = (id: string) => kinds[id] as never;
  expect(buildRows(ids, kindOf, "detailed").map((r) => r.key)).toEqual(ids);
  expect(buildRows(ids, kindOf, "compact").map((r) => [r.key, r.ids])).toEqual([
    ["u", ["u"]], ["steps:r", ["r", "t1", "t2"]], ["a", ["a"]], ["steps:t3", ["t3"]], ["d", ["d"]],
  ]);
});
