import { describe, expect, test } from "bun:test";
import { mcpRefusal, pullRequestTool, toolRefusal } from "../src/control/session-policy.ts";

/**
 * The pull-request policy against the real tool names of the MCP servers behind the relay (docs/git.md, "The policy
 * of a session"):
 * - Azure DevOps: `@azure-devops/mcp` 2.11.1 (the Switchboard sidecar) and the remote server (the Switchboard preset).
 *   `repo_pull_request_write` does create, update (with auto-complete), reviewers and votes by its `action`.
 * - GitHub: the remote MCP server (github/github-mcp-server).
 * A tool whose name says pull request and that is not a known read or review tool fails closed.
 */

const PREFIX = "agent/footing/";
const none = { git: "read", pullRequest: "none" } as const;
const draft = { git: "push-branch", branchPrefix: PREFIX, pullRequest: "draft" } as const;
const open = { git: "push-branch", branchPrefix: PREFIX, pullRequest: "open" } as const;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("Azure DevOps repo_pull_request_write (@azure-devops/mcp 2.11.1)", () => {
  const tool = "ado__repo_pull_request_write";

  test("pullRequest none: every create and update is refused", () => {
    expect(toolRefusal(none, tool, { action: "create", isDraft: true })).toContain('pullRequest "none"');
    expect(toolRefusal(none, tool, { action: "update", pullRequestId: 4, title: "x" })).toContain('pullRequest "none"');
  });

  test("pullRequest draft: a create needs isDraft true; the agent's own draft key does not count", () => {
    expect(toolRefusal(draft, tool, { action: "create" })).toContain('"isDraft": true');
    expect(toolRefusal(draft, tool, { action: "create", isDraft: false })).toContain('"isDraft": true');
    expect(toolRefusal(draft, tool, { action: "create", draft: true })).toContain('"isDraft": true');
    expect(toolRefusal(draft, tool, { action: "create", isDraft: true })).toBeNull();
  });

  test("pullRequest draft: an update that makes it ready is refused; another update is allowed", () => {
    expect(toolRefusal(draft, tool, { action: "update", pullRequestId: 4, isDraft: false })).toContain("stays a draft");
    expect(toolRefusal(draft, tool, { action: "update", pullRequestId: 4, title: "x" })).toBeNull();
  });

  test("any pullRequest: auto-complete is a completion and is refused", () => {
    for (const policy of [none, draft, open]) {
      expect(toolRefusal(policy, tool, { action: "update", pullRequestId: 4, autoComplete: true })).toContain("cannot merge");
    }
    expect(toolRefusal(open, tool, { action: "update", pullRequestId: 4, autoComplete: false })).toBeNull();
  });

  test("reviewers and votes are review work: allowed", () => {
    for (const policy of [none, draft, open]) {
      expect(toolRefusal(policy, tool, { action: "update_reviewers", pullRequestId: 4, reviewerIds: ["r"], reviewerAction: "add" })).toBeNull();
      expect(toolRefusal(policy, tool, { action: "vote", pullRequestId: 4, vote: "Approved" })).toBeNull();
    }
  });

  test("an unknown or missing action fails closed for none and draft", () => {
    for (const args of [{}, { action: "complete" }, { action: 7 }]) {
      expect(toolRefusal(none, tool, args)).not.toBeNull();
      expect(toolRefusal(draft, tool, args)).not.toBeNull();
    }
  });

  test("pullRequest open: a create is allowed", () => {
    expect(toolRefusal(open, tool, { action: "create" })).toBeNull();
  });

  test("the MCP body is refused through the relay check", () => {
    const body = encode({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: tool, arguments: { action: "create", isDraft: false } } });
    expect(mcpRefusal(draft, body)?.refused.map((item) => item.tool)).toEqual([tool]);
  });

  test("the read and comment tools stay allowed", () => {
    for (const name of ["ado__repo_pull_request", "ado__repo_pull_request_org", "ado__repo_pull_request_thread", "ado__repo_pull_request_thread_write"]) {
      expect(toolRefusal(none, name, { action: "list" })).toBeNull();
    }
  });
});

describe("Azure DevOps repo_file_write: a content write around the Git proxy", () => {
  test("the git level and the branch prefix apply", () => {
    expect(toolRefusal(none, "ado__repo_file_write", { action: "update", branchName: `${PREFIX}x` })).toContain('git "read"');
    expect(toolRefusal(draft, "ado__repo_file_write", { action: "update", branchName: "main" })).toContain(PREFIX);
    expect(toolRefusal(draft, "ado__repo_file_write", { action: "update", branchName: `${PREFIX}x` })).toBeNull();
  });
});

describe("GitHub remote MCP server", () => {
  test("create_pull_request: draft needs the key draft; isDraft is not a key of this tool", () => {
    expect(toolRefusal(draft, "github__create_pull_request", { isDraft: true })).toContain('"draft": true');
    expect(toolRefusal(draft, "github__create_pull_request", { draft: true })).toBeNull();
  });

  test("a tool that has Copilot open the pull request: Sand cannot force a draft, so none and draft refuse it", () => {
    for (const name of ["github__create_pull_request_with_copilot", "github__assign_copilot_to_issue", "github__assign_copilot_to_issue_with_intent"]) {
      expect(toolRefusal(none, name, { owner: "o", repo: "r" })).toContain('pullRequest "none"');
      expect(toolRefusal(draft, name, { owner: "o", repo: "r", draft: true })).toContain("cannot keep");
      expect(toolRefusal(open, name, { owner: "o", repo: "r" })).toBeNull();
    }
  });

  test("update_pull_request_branch is an update: refused by none, allowed by draft", () => {
    expect(toolRefusal(none, "github__update_pull_request_branch", { pullNumber: 1 })).toContain('pullRequest "none"');
    expect(toolRefusal(draft, "github__update_pull_request_branch", { pullNumber: 1 })).toBeNull();
  });

  test("the read and review tools stay allowed", () => {
    for (const name of [
      "github__pull_request_read",
      "github__list_pull_requests",
      "github__search_pull_requests",
      "github__pull_request_review_write",
      "github__add_comment_to_pending_review",
      "github__add_reply_to_pull_request_comment",
      "github__request_copilot_review",
    ]) {
      expect(toolRefusal(none, name, { method: "create" })).toBeNull();
    }
  });
});

describe("an unknown tool whose name says pull request", () => {
  test("a write name fails closed for none and draft; open allows it; a merge word is refused always", () => {
    for (const name of ["x__close_pull_request", "x__label_pull_request", "x__pull_request_write", "x__set_pr_labels"]) {
      expect(toolRefusal(none, name, {})).not.toBeNull();
      expect(toolRefusal(draft, name, {})).not.toBeNull();
      expect(toolRefusal(open, name, {})).toBeNull();
    }
    expect(toolRefusal(open, "x__pull_request_auto_complete", {})).toContain("cannot merge");
  });

  test("a read name is allowed", () => {
    for (const name of ["x__get_pull_request_status", "x__list_prs", "x__search_pull_requests"]) {
      expect(toolRefusal(none, name, {})).toBeNull();
    }
  });

  test("a tool with no pull request in its name is not a pull-request tool", () => {
    expect(pullRequestTool("github__get_me", {})).toBeNull();
    expect(pullRequestTool("ado__wit_work_item_link_write", { action: "link_to_pull_request" })).toBeNull();
  });
});

describe("pullRequestTool: the one list that the recorder also uses", () => {
  test("the create and update tools and their draft key", () => {
    expect(pullRequestTool("github__create_pull_request", {})).toEqual({ kind: "create", draftKey: "draft" });
    expect(pullRequestTool("github__update_pull_request", {})).toEqual({ kind: "update", draftKey: "draft" });
    expect(pullRequestTool("ado__repo_pull_request_write", { action: "create" })).toEqual({ kind: "create", draftKey: "isDraft" });
    expect(pullRequestTool("ado__repo_pull_request_write", { action: "update" })).toEqual({ kind: "update", draftKey: "isDraft" });
    expect(pullRequestTool("ado__repo_pull_request_write", { action: "update", autoComplete: true })).toEqual({ kind: "merge" });
    expect(pullRequestTool("ado__repo_create_pull_request", {})).toEqual({ kind: "create", draftKey: "isDraft" });
  });
});
