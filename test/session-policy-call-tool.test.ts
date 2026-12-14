import { describe, expect, test } from "bun:test";
import { pullRequestCalls } from "../src/control/pull-requests.ts";
import { effectiveCall, mcpRefusal, toolRefusal } from "../src/control/session-policy.ts";

/**
 * The policy and the record of the pull requests for a call through the meta-tool `call_tool` of an MCP gateway
 * (`call_tool({ name, arguments })` calls the tool `name`). The policy is the one of the tool that the call names
 * (docs/git.md, "The policy of a session").
 */

const PREFIX = "agent/footing/";
const none = { git: "read", pullRequest: "none" } as const;
const draft = { git: "push-branch", branchPrefix: PREFIX, pullRequest: "draft" } as const;
const open = { git: "push-branch", branchPrefix: PREFIX, pullRequest: "open" } as const;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const wrap = (name: string, args?: unknown) => (args === undefined ? { name } : { name, arguments: args });

describe("call_tool: the policy is the policy of the tool that it names", () => {
  test("a merge is refused with every pull-request policy", () => {
    for (const policy of [none, draft, open]) {
      expect(toolRefusal(policy, "call_tool", wrap("github__merge_pull_request", { pullNumber: 4 }))).toContain("cannot merge");
      expect(toolRefusal(policy, "default__call_tool", wrap("github__merge_pull_request", { pullNumber: 4 }))).toContain("cannot merge");
    }
  });

  test("Azure DevOps auto-complete is refused", () => {
    const args = wrap("ado__repo_pull_request_write", { action: "update", pullRequestId: 4, autoComplete: true });
    for (const policy of [none, draft, open]) expect(toolRefusal(policy, "call_tool", args)).not.toBeNull();
  });

  test("pullRequest draft: a create needs draft true", () => {
    expect(toolRefusal(draft, "call_tool", wrap("github__create_pull_request", { head: `${PREFIX}x`, base: "main" }))).toContain('"draft": true');
    expect(toolRefusal(draft, "call_tool", wrap("github__create_pull_request", { head: `${PREFIX}x`, base: "main", draft: false }))).toContain('"draft": true');
    expect(toolRefusal(draft, "call_tool", wrap("github__create_pull_request", { head: `${PREFIX}x`, base: "main", draft: true }))).toBeNull();
  });

  test("the draft key of the meta-tool itself does not count", () => {
    expect(toolRefusal(draft, "call_tool", { name: "github__create_pull_request", draft: true, arguments: { head: `${PREFIX}x` } })).toContain('"draft": true');
  });

  test("pullRequest none: a create is refused; a read is allowed", () => {
    expect(toolRefusal(none, "call_tool", wrap("github__create_pull_request", { draft: true }))).toContain('pullRequest "none"');
    expect(toolRefusal(none, "call_tool", wrap("github__pull_request_read", { method: "get", pullNumber: 4 }))).toBeNull();
  });

  test("a Git write tool follows the git level and the branch prefix", () => {
    expect(toolRefusal(none, "call_tool", wrap("github__push_files", { branch: `${PREFIX}x` }))).toContain('git "read"');
    expect(toolRefusal(open, "call_tool", wrap("github__push_files", { branch: "main" }))).toContain(`under "${PREFIX}"`);
    expect(toolRefusal(open, "call_tool", wrap("github__push_files", { branch: `${PREFIX}x` }))).toBeNull();
  });

  test("a call that does not name one tool fails closed with a policy", () => {
    for (const args of [{}, { name: 4 }, wrap("call_tool", wrap("github__merge_pull_request")), wrap("x__call_tool", {}), wrap("github__get_me", "text"), wrap("github__get_me", [1]), wrap("github__get_me", null)]) {
      expect(toolRefusal(open, "call_tool", args as Record<string, unknown>)).toContain("does not name one tool");
    }
  });

  test("no arguments is an empty object; a tool with no policy is allowed", () => {
    expect(effectiveCall("call_tool", wrap("github__get_me"))).toEqual({ name: "github__get_me", args: {} });
    expect(toolRefusal(open, "call_tool", wrap("github__get_me"))).toBeNull();
    expect(toolRefusal(open, "tool_search", { query: "merge pull request" })).toBeNull();
  });

  test("no policy: nothing is refused, as before", () => {
    expect(toolRefusal({}, "call_tool", wrap("github__merge_pull_request"))).toBeNull();
    expect(toolRefusal({}, "call_tool", {})).toBeNull();
  });

  test("mcpRefusal: the wrapped merge in a request body gets an error result that names the real tool", () => {
    const body = encode({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "call_tool", arguments: wrap("github__merge_pull_request", { pullNumber: 4 }) } });
    const refusal = mcpRefusal(open, body);
    expect(refusal?.refused).toEqual([{ tool: "call_tool", reason: expect.stringContaining("github__merge_pull_request is refused") }]);
    expect(refusal?.answer).toMatchObject({ id: 7, result: { isError: true } });
  });
});

describe("enforced MCP tool patterns", () => {
  const toolCall = (name: string, args: unknown = {}) => encode({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name, arguments: args } });
  const allowed = ["github__get_*"];

  test("a direct call outside the stored patterns is a JSON-RPC tool error", () => {
    const refusal = mcpRefusal({}, toolCall("github__search_repositories"), allowed);
    expect(refusal?.refused[0]?.reason).toContain("github__search_repositories is refused");
    expect(JSON.stringify(refusal?.answer)).toContain('"isError":true');
    expect(JSON.stringify(refusal?.answer)).toContain("sand: Do not try another way");
  });

  test("call_tool checks its inner tool against the stored patterns", () => {
    const refusal = mcpRefusal({}, toolCall("call_tool", wrap("github__search_repositories", {})), allowed);
    expect(refusal?.refused).toEqual([{ tool: "call_tool", reason: expect.stringContaining("github__search_repositories is refused") }]);
  });

  test("a matching call and tool_search pass; no patterns deny every other tool", () => {
    expect(mcpRefusal({}, toolCall("github__get_me"), allowed)).toBeNull();
    expect(mcpRefusal({}, toolCall("tool_search", { query: "repositories" }), [])).toBeNull();
    expect(mcpRefusal({}, toolCall("call_tool", wrap("github__get_me", {})), allowed)).toBeNull();
    expect(mcpRefusal({}, toolCall("github__get_me"), [])?.refused).toHaveLength(1);
  });

  test("without enforcement, an out-of-pattern call keeps the old behavior", () => {
    expect(mcpRefusal({}, toolCall("github__search_repositories"))).toBeNull();
  });
});

describe("call_tool: the record of the pull requests sees the tool that it names", () => {
  test("a wrapped create is a create call with the inner arguments", () => {
    const inner = { owner: "o", repo: "r", head: `${PREFIX}x`, base: "main", draft: true };
    const calls = pullRequestCalls(encode({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "call_tool", arguments: wrap("github__create_pull_request", inner) } }));
    expect([...calls.values()]).toEqual([{ tool: "github__create_pull_request", kind: "create", args: inner }]);
  });

  test("a wrapped read, a malformed call and a nested call are not in the record", () => {
    for (const args of [wrap("github__pull_request_read", {}), {}, wrap("call_tool", wrap("github__create_pull_request", {}))]) {
      expect(pullRequestCalls(encode({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "call_tool", arguments: args } })).size).toBe(0);
    }
  });
});
