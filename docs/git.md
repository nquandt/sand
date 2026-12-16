# Git access for sandboxes

This document tells how an agent in a sandbox uses Git with no Git token in the sandbox. It covers the requirements GIT-1 to GIT-6 and the decision DEC-7 in `requirements.md`.

## The rule

A sandbox holds no Git token. The Git tokens of an engineer are only in the control plane. This is the same rule as for the model logins: an agent that reads all files of its sandbox finds only the sandbox token, and `sand delete` revokes that token.

## The flow

```
git in the sandbox ──(sandbox token)──▶ Git proxy in the control plane ──(login of the engineer)──▶ Git host
```

1. One time, the engineer runs `sand login github`. The control plane starts the device flow of a GitHub App. The engineer opens the page, types the code and approves. The control plane gets the user token and keeps it sealed. The computer of the engineer gets no token.
2. `sand new` and `sand agent` write the file `~/.sand/gitconfig` into the sandbox. It tells Git two things. An address of the Git host (`https://github.com/...`, `git@github.com:...`) goes to `<control plane>/git/github.com/...`. The password for that address is the sandbox token from the file `~/.sand/token`.
3. The agent runs a normal `git clone`, `git fetch` or `git push`. The proxy finds the engineer of the sandbox token, opens the login of that engineer, and sends the request to the Git host with the token of the engineer.
4. The control plane renews the user token before it is too old. The engineer does nothing. An engineer logs in again only if the refresh token gets no use for 6 months, or if an administrator revokes the approval.

The proxy is a part of the control plane service. It adds no resource and no cost while it does no work.

## What the proxy permits

The proxy speaks only the Git smart HTTP protocol. It permits three operations for each repository:

| Request | Function |
|---|---|
| `GET <repository>/info/refs?service=git-upload-pack` or `git-receive-pack` | List the refs before a fetch or a push. |
| `POST <repository>/git-upload-pack` | Clone and fetch. |
| `POST <repository>/git-receive-pack` | Push. |

All other paths give 404. Thus the sandbox cannot reach the API or the web pages of the Git host through the proxy. The proxy writes an audit record for each push, with the sandbox and the repository. A challenge of the Git host (401 or 403) goes to the sandbox as 403 with no detail of the token. The message names the status of the Git host, for example `(HTTP 401)` or `(HTTP 403, TF401027)`.

One Git request can have a body of 64 MB at most. A push with more data must go in parts.

Git sends a push larger than `http.postBuffer` (1 MiB by default) in chunks. Before that request, Git sends a probe: a `POST` to `git-receive-pack` with only a flush packet (`0000`). The probe changes no ref, thus the proxy sends it to the Git host with no guard and no push record. Before 0.44.0 the proxy refused the probe with 403, and Git showed `error: RPC failed; HTTP 403` for each push larger than 1 MiB.

### Failed Git requests

Each answer of the proxy has the header `x-sand-request-id` (`git_` and 32 hexadecimal characters). When a request fails after the proxy knows the sandbox, the proxy writes one audit record `git.failed`. A request with no sandbox token or a bad one (401) has no record.

| Field | Value |
|---|---|
| `requestId` | The ID of the request, the same as the header. |
| `stage` | Where the request stopped: `policy`, `credential`, `body`, `parse`, `guard` or `upstream`. |
| `reason`, `status` | The error code and the HTTP status that the proxy gave. `unreadable_push`: the proxy could not read the ref updates of the push (stage `parse`). |
| `userId`, `sandboxId`, `host`, `repository`, `operation`, `access` | Who sent the request, and to which repository. |
| `refs` | The refs of a push, when the proxy could read them. |
| `credential` | `login` (the login of the engineer), `installation` or `managed-identity`. |
| `refresh` | The refresh of the login in this request: `not_due`, `refreshed`, `failed` (the provider did not answer; the old token stayed), `expired` (the engineer must log in again), `skipped` or `no_login`. |
| `loginExpiresIn` | Seconds until the access token of the login ends, when the request used it. Below 0: the token had ended. |
| `upstream` | The answer of the Git host, when the request got to it: `status`, the Azure DevOps error `code` (`TF...` or `VS...` from `x-tfs-serviceerror`), and its request IDs in `ids` (`activityid`, `x-vss-e2eid`, `x-tfs-session`, `x-github-request-id`, `x-ms-request-id`, `x-msedge-ref`). |

The record has no token, no header value other than these IDs, and no body. The refusals of a policy keep their own records (`git.refused`, `git.push.refused`), and these records also have the `requestId`.

Git shows the request ID:

- A push that the proxy can read gets the report of `receive-pack`: Git shows `remote: sand: <message> (sand request git_...)` and `[remote rejected] <branch> (sand request git_...)`.
- An error of `info/refs` goes to Git as text: Git shows it as `remote: ...`.
- To another error of a `POST`, Git shows only `RPC failed; HTTP <status>`. Then run Git with `GIT_TRACE_CURL=1` to see the header `x-sand-request-id`, or find the record by the sandbox.

To find a record:

```sh
sand git-failures git_<32 hexadecimal characters>    # one request
sand git-failures <sandbox ID>                       # the newest failures of one sandbox
sand git-failures --all <sandbox ID>                 # an admin: the records of all users
```

The API is `GET /v1/git-failures` (the records of the caller) and `GET /v1/admin/git-failures` (all users, an admin only), with the filters `request`, `sandbox`, `since` (an ISO time) and `limit` (1 to 500, default 50). The answer is `{ "failures": [...] }`, the newest first.

How to read a record of the stage `upstream`:

- `upstream.status` 401: the Git host refused the credential. Look at `refresh` and `loginExpiresIn`. `refresh: failed` with `loginExpiresIn` below 0 means that the refresh failed and the token had ended.
- `upstream.status` 403: the Git host refused the operation. On Azure DevOps, `TF401027` is a missing Git permission (for example "Contribute" or "Create branch"). Give `upstream.ids.activityid` to the Azure DevOps administrator.

### Protected branches

The proxy refuses a push that changes a protected branch. The protected branches are `main`, `master`, and the default branch of the repository. The names are not case-sensitive. The rule applies to each sandbox and each agent, because the sandbox has no other path to the Git host. Thus an agent must push another branch and open a pull request.

1. The proxy reads the ref updates of the push: the pkt-lines before the pack.
2. The proxy gets the default branch: `symref=HEAD` in the `git-upload-pack` advertisement of the repository, with the same token. If this request fails, `main` and `master` stay protected.
3. If one update changes a protected branch (a new commit, a forced push, or a delete), the proxy refuses all the push. No ref changes, and no request goes to `git-receive-pack` of the Git host.
4. The proxy writes the audit record `git.push.refused` with the repository and the branches.
5. Git in the sandbox shows `[remote rejected] main (protected branch: push another branch and open a pull request)`, and the line `remote: sand: ...` with the reason.

An empty repository has no protected branch: the first push can make `main`. If the proxy cannot read the ref updates (for example a signed push), it refuses the push with 403 and writes the record `git.failed` with the stage `parse` (see "Failed Git requests").

This rule does not replace the branch protection of the Git host. It is the rule of sand for its agents. A person with a token outside sand is not in its scope.

### When a push fails

Some pushes cannot go from a sandbox. Examples: a push to a protected branch, or a change in `.github/workflows/*` when the GitHub App has no "Workflows" permission. Then an engineer pushes the commits from a computer.

Each prepare of a sandbox (connectSandbox) writes these files:

- `~/.local/bin/sand-handoff`: a command that changes nothing. Run it in a repository under `/workspace`. It shows the sandbox, the branch, the Git host, the commits that are not on the Git host, and the commands for the engineer. It gives a warning about work that is not committed.
- `~/.claude/skills/sand-handoff/SKILL.md` and `~/.omp/agent/skills/sand-handoff/SKILL.md`: a skill with the procedure for the agent. [not verified: omp reads skills from this folder]
- A hint between `<!-- sand:begin -->` and `<!-- sand:end -->` in `~/.claude/CLAUDE.md` and `~/.omp/agent/AGENTS.md`. The hint tells the agent to commit the work, run `sand-handoff`, and give its output to the engineer. The rest of each file stays the same.

The engineer runs the commands that `sand-handoff` shows. Example:

```sh
git clone https://github.com/<owner>/<repo> <repo>
sand pull <sandbox> <repo> --into <repo> --start
git -C <repo> log --oneline -n 5 refs/sand/<sandbox>/<branch>
git -C <repo> push origin refs/sand/<sandbox>/<branch>:refs/heads/<branch>
```

If the branch is `main`, `master`, or the default branch, the command pushes to the branch `sand/<sandbox>`. For a sandbox that the web page made, `sand pull` has no local clone on record. Thus the first command makes the clone, and `--into` gives it.

## The policy of a session

The create call of a session with a new sandbox (`POST /v1/sessions` with `sandbox: { new: {} }`, from a person, a
service or an agent host) can carry a policy for that sandbox (platform ADR 0013, R-15; ADR 0015, S7):

```json
{ "policy": { "git": "push-branch", "branchPrefix": "agent/builder/", "pullRequest": "draft", "repositories": ["nquandt/sand"] } }
```

| Field | Values | Effect |
|---|---|---|
| `git` | `none` | The Git proxy refuses each request: clone, fetch and push. `repos` on the same call is a 400. |
| | `read` | Clone and fetch. Each push is refused. |
| | `push-branch` | A push can update only `refs/heads/<branchPrefix>...`: no other branch, no default branch, no tag. A delete under the prefix is allowed. |
| `branchPrefix` | 1 to 5 path parts, each followed by `/` | Required with `push-branch`, refused with another value. |
| `pullRequest` | `none`, `draft`, `open` | The MCP calls through `/relay/<name>` (below). |
| `repositories` | 0 to 20 repository keys | S7. The Git proxy refuses every other repository, for clone, fetch and push, with no approval request. A `repos` entry of the same call that is not in the list is a 400. |

`repositories` takes the keys of `@sand/repo-key`: `owner/name` (GitHub, also `github.com/owner/name`),
`dev.azure.com/<org>/<project>/<repo>`, `<host>/<path>`. Each entry is one repository: no empty entry, no wildcard
(the patterns of the deployment list have none either), no owner prefix (`github.com/nquandt`), no URL, scheme or
credential, no key two times (the comparison ignores case and the GitHub host). At most 20
(`MAX_POLICY_REPOSITORIES`, the `MAX_REPOS` of a session; `src/contract/session.ts`). `[]` permits no
repository. Validation: `sessionPolicyProblem` (`src/contract/session.ts`), 400 `invalid`.

Not set: no limit, as before. The policy only narrows. The repository list of the deployment, the protected
branches (a push to the default branch is still refused under the prefix rule and the rule of protected branches),
the Git policy of an identity and the login of the person still apply. A policy is refused (400) without
`sandbox: { new: {} }`: an existing sandbox keeps its own. The policy belongs to the sandbox for its life (table
`sandbox_policies`), also after its session is archived; a fresh start (`from`) does not take it. `GET` of the
session shows it as `policy` (null when none).

**Required for delegated sessions (S7).** A session with a sandbox (`sandbox: { new: {} }` or `sandboxId`) that an
app-only service (`x-sand-on-behalf-of`) or an agent host makes for a person must carry `policy.git` and
`policy.repositories` (for `sandboxId`: the policy that the sandbox has) (`needsRunPolicy`,
`src/control/sessions/api.ts`). An agent host acting for a person gets `400 policy_required` now. An
app-only service has a window of one minor release (platform ADR 0015: the old form and the new one for one minor
release): in 0.32.0 its session without them is made, with the audit record `session.policy_missing` (`caller`,
`owner`, `sessionId`, `sandboxId`; `src/control/sessions/api.ts`) and the answer header
`x-sand-deprecation: policy-required-next-minor`; its sandbox then has no repository list (approvals as before).
The window goes on in 0.33.0, as Orchestra does not send the policy yet; the release that ends it sets
`APP_RUN_POLICY_REQUIRED` (`src/control/sessions/api.ts`) to true: then `400
policy_required`. A person's own session (CLI, web), a delegated token of a service and an agent owner: optional, as
before.

**Updates only narrow (S7).** `PATCH /v1/sessions/<id>` with `policy` (the whole new policy) replaces the policy of
the sandbox of the session when it is the same or narrower in each field (`policyWidening`,
`src/contract/session.ts`): no repository added, `git` only down (`push-branch` → `read` → `none`), a
`branchPrefix` only longer, `pullRequest` only down, no feed added, and no field dropped (not there is no limit).
Else `403 policy_widening`; the store checks it in the transaction that writes it
(`PolicyWideningError`, `src/control/sessions/store.ts`). A sandbox with no policy takes any policy. A session with no sandbox: 409.

**The Git proxy.** It reads the policy of the sandbox before the repository list and before it adds a credential,
thus a refusal never reaches the Git host:

- `none` and `read` refuse with `403` and lines that Git shows as
  `remote: sand: This sandbox has no Git access: the policy of its session is git "none".` (or `... can clone and
  fetch, but not push ... git "read".`) and `remote: sand: Do not try another way. Tell the user, and do other
  work.` Audit `git.refused` with `reason: "session_policy"` and `policy`, at most once an hour for each sandbox,
  repository and access (as for the repository list). Thus with `git: "read"` a push to a repository of
  `repositories` is still refused.
- `push-branch` refuses the whole push when one ref is outside the prefix. Git shows
  `! [remote rejected] <ref> (outside the branch prefix <prefix> of this session)` and the `remote: sand:` line
  `<ref>: this sandbox pushes only branches under "<prefix>" ...`. Audit `git.push.refused` with
  `reason: "branch_prefix"`, `refs` and `prefix`.
- `repositories` (S7) applies after the repository list of the deployment and before the approvals
  (`proxyDecision`, `src/control/git-access.ts`; called from the Git proxy in `src/control/service.ts`). A refusal of the list
  (`deny`, an agent owner, no key) stays as it is. A key outside `repositories` gets `403`, for read and for write,
  and no approval request: no person is there to approve. Git shows
  `remote: sand: The policy of this run does not include github.com/<owner>/<name>: this sandbox cannot use it.` and
  `remote: sand: Do not try another way to get this repository. Tell the user, and do other work.` Audit
  `git.refused` with `reason: "not_in_run_policy"`, `repository`, `access`, `sandboxId` and `sessionId` (the
  session that made the policy), at most once an hour for each sandbox, repository and access. A key in
  `repositories` that the deployment list does not have (with `outside: "ask"`) is refused too, with no approval
  request (platform ADR 0015, decision 4): `remote: sand: github.com/<owner>/<name> is not on the repository list of
  this deployment, and this run has no person to approve it: this sandbox cannot use it.`, the same second line, and
  `git.refused` with `reason: "not_in_deployment_list"` and the `sessionId`. A `repos` clone of such a key at the
  create is `403 not_allowed`. A sandbox with no run policy (a person's own session) keeps the approvals
  (repository-approvals.md).

**Pull requests.** Sand has no pull-request API of its own: an agent opens a pull request with an MCP tool of a
gateway (Switchboard: `github__*`, `ado__*`) or of a relay. The relay reads each JSON-RPC `tools/call` (also in a
batch) and answers a refused call itself with an MCP tool error whose text starts with `sand: <tool> is refused`
(the call does not leave Sand; audit `mcp.refused` with the tool):

Sand sorts each tool by the name after the gateway prefix `<upstream>__` (`pullRequestTool` in
`src/control/session-policy.ts`). The list has the pull-request tools of the GitHub remote MCP server and of the Azure
DevOps MCP server (the sidecar `@azure-devops/mcp` 2.11.1 and the remote server):

| Kind | Tools |
| --- | --- |
| Read | `pull_request_read`, `list_pull_requests`, `search_pull_requests`, `repo_pull_request`, `repo_pull_request_org`, `repo_pull_request_thread`; also an unknown pull-request name that starts with `get_`, `list_`, `search_` or `read_` |
| Review | `pull_request_review_write`, `add_comment_to_pending_review`, `add_reply_to_pull_request_comment`, `request_copilot_review`, `repo_pull_request_thread_write`; `repo_pull_request_write` with `action` `update_reviewers` or `vote` |
| Create | `create_pull_request` (draft key `draft`), `repo_create_pull_request` (`isDraft`), `repo_pull_request_write` with `action: "create"` (`isDraft`) |
| Update | `update_pull_request` (`draft`), `update_pull_request_branch`, `repo_update_pull_request` (`isDraft`), `repo_pull_request_write` with `action: "update"` (`isDraft`) |
| Merge | `merge_pull_request`; `repo_pull_request_write` or `repo_update_pull_request` with `autoComplete: true` |
| Delegate | `create_pull_request_with_copilot`, `assign_copilot_to_issue`, `assign_copilot_to_issue_with_intent`: Copilot opens the pull request, so Sand cannot see or set its draft flag |
| Write | Each other tool whose name has `pull_request`, `pullrequest`, `pr` or `ready_for_review` as a word: a merge word (`merge`, `complete`, `auto_complete`) makes it Merge, `create` Create, `update` Update, `ready_for_review` Ready, else Write. `repo_pull_request_write` with no known `action` is Write too |

The policy:

- `pullRequest: "none"`: Create, Update, Ready, Delegate and Write are refused.
- `pullRequest: "draft"`: a Create needs the draft key of the tool set to `true` (`"draft": true` for GitHub,
  `"isDraft": true` for Azure DevOps; the key of the other host does not count, because the server ignores it). An
  Update that sets the draft key to `false`, and Ready, are refused. Delegate and Write are refused: Sand cannot keep
  their pull request a draft, so it refuses them.
- `pullRequest: "open"`: only Merge is refused.
- Any `pullRequest`: Merge is refused, also auto-complete.
- Read and Review are allowed with each policy: they do not open, change or merge a pull request.
- `git` not `push-branch`: the tools that write content around the Git proxy (`push_files`,
  `create_or_update_file`, `delete_file`, `create_branch`, `repo_create_branch`, `repo_file_write`) are refused; with
  `push-branch` their `branch` (or `branchName`) must be under the prefix.

**A call through `call_tool`.** An MCP gateway can give the meta-tool `call_tool({ name, arguments })`, which calls
the tool `name` (Switchboard does). For the policy, and for the record of the pull requests (below), such a call is
the call of the tool that it names, with the inner arguments (`effectiveCall` in `src/control/session-policy.ts`). A
`call_tool` that names no tool, names `call_tool` again, or has arguments that are not an object is refused when the
session has a policy.

A relay call with a `content-encoding` (a compressed body, which Sand cannot read) gets 415 when a session policy or
enforced gateway tools apply.
Each relayed call of a sandbox with a policy also carries `x-sand-policy: <the policy as JSON>`, so that a gateway can
apply the same rules to tools that Sand does not know. The pull-request policy does not check other tool names (for example
`wit_work_item_link_write`, which links a work item to a pull request); a session MCP entry with `enforce: true`
separately constrains gateway tool calls (docs/mcp.md). The caller (Agent Plane) gives a persona with
`pullRequest: "none"` no pull-request MCP server. A session can also carry a fixed Switchboard profile (`switchboardProfile`),
sent as `x-sand-profile` ([service-callers.md](service-callers.md#the-switchboard-profile-of-a-session)).

## The pull requests of a session

Sand records each pull request that a session opens. A service (Orchestra, Agent Plane, Footing) can then show "this
run opened pull request X" and does not read the text of the agent.

**Where Sand sees it.** The agent opens a pull request with an MCP tool through `/relay/<name>` (a gateway or a
service relay; above). The answer of the Git host comes back through the control plane. The control plane reads the
answer only for a `tools/call` (also in a batch) whose tool is a Create or an Update in the list of the policy (above:
`pullRequestTool`), for example `create_pull_request`, `update_pull_request`, and `repo_pull_request_write` with
`action` `create` or `update`. It reads a JSON answer and an event stream (`text/event-stream`), at most
4 MiB (`OBSERVE_LIMIT`). The bytes go to the sandbox unchanged. Code: `src/control/pull-requests.ts`, called from the
relay in `src/control/service.ts`.

**What counts.** Only a JSON-RPC `result` with the same `id` as the call, with an HTTP status 2xx and no `isError`.
The result is `structuredContent`, or the first text part that is a JSON object.

- GitHub (`github.com` and a GitHub Enterprise Server): the address `html_url` (or `_links.html.href`, or the REST
  `url` `https://api.github.com/repos/<owner>/<repo>/pulls/<n>`) must be `https://<host>/<owner>/<repo>/pull/<n>`.
  The address gives the host, the repository and the number. `number`, when the answer has it, must be the same.
  `head.ref`, `base.ref` and `draft` come from the answer. The GitHub MCP server can give a short answer
  `{ "id", "url" }`: then `head`, `base` and `draft` come from the arguments of the same call (`head`, `base`, `draft`),
  which the host accepted, and only when its `owner` and `repo` are the repository of the address. Else they are null.
- Azure DevOps: `pullRequestId`, and the repository from `repository.webUrl`, or from the organization of
  `repository.url` (or `url`) with `repository.project.name` and `repository.name`. An answer that gives only the
  name of the repository and of the project (`@azure-devops/mcp` 2.11.1 gives `repository` and `project` as names)
  counts when exactly one Azure DevOps repository of the session has
  that name (and that project): in `policy.repositories`, `repos` or `usedRepos`. `sourceRefName`, `targetRefName` and `isDraft` come
  from the answer. The address is `https://dev.azure.com/<org>/<project>/_git/<repo>/pullrequest/<n>`.

Sand never takes the number, the address or the repository from the arguments or the text of the agent. A result that
does not name its repository records nothing.

**What Sand keeps.** Table `session_pull_requests`: the session (the chat session of the sandbox at the call), the
sandbox, the host, the repository key, the number, the address, `head`, `base`, `draft`, the time of the create and of
the last update. One row for each session, repository and number; at most 100 for a session
(`MAX_SESSION_PULL_REQUESTS`). A later create answer for the same pull request and an update answer change `head`,
`base` and `draft` (a value that the answer does not give stays). An update of a pull request that the session did not
open records nothing. A new row gets the audit record `pull_request.opened` (`sandboxId`, `sessionId`, `service`,
`tool`, `host`, `repository`, `number`).

**Who sees it.** The session shows `pullRequests` on `GET /v1/sessions/<id>` and in `GET /v1/sessions`, the oldest
first. The usual access rules apply: the owner, and a service for the sessions that it made (`via`). A new row also
writes the row `pull_request.opened` in the event feed of the service that made the session (`GET /v1/events`), only
with `include=pull_requests` ([service-callers.md](service-callers.md#the-paths-a-service-can-use)). `sand sessions
show <id>` shows one line for each, and `--json` gives the session with `pullRequests`.

```json
{
  "pullRequests": [
    {
      "host": "github.com",
      "repository": "octo/app",
      "number": 7,
      "url": "https://github.com/octo/app/pull/7",
      "head": "agent/builder/fix",
      "base": "main",
      "draft": true,
      "sandboxId": "<sandbox ID>",
      "createdAt": "2026-12-14T10:00:00.000Z",
      "updatedAt": "2026-12-14T10:00:00.000Z"
    }
  ]
}
```

**Limits.** Sand does not see these pull requests:

- A pull request that a person or another program opens outside the relay (the web page of the host, a token outside
  the sandbox), and a call to an MCP server that the sandbox reaches directly, not through `/relay/<name>`.
- A pull request that `git push` opens with push options or a server hook: the Git proxy sees the push, not a pull
  request.
- A tool that is not a Create or an Update in the list of the policy (for example the Copilot tools that open a
  pull request, and an auto-complete update), an answer with no JSON object, an answer larger than 4 MiB before the result, and a compressed request body.
- A merge, a close or a change of the state. The row keeps no state.

## Who the Git host sees

The token is a user token of a GitHub App ("user-to-server"). The permissions are those that the engineer has and the App has, in the repositories where an administrator installed the App. GitHub shows the engineer as the person who pushed. No engineer makes a personal access token, and no shared service token exists.

A sandbox with an agent identity that has a Git policy uses an installation token of the App. See "Unattended work".

### The Git identity

The gitconfig of the sandbox (`~/.sand/gitconfig`) has `user.name` and `user.email` of the GitHub login. Thus a commit in the sandbox has the person of the token as its author.

- The control plane reads the account with `GET /user` and the user token. It keeps the result in memory, one call for each login. A new login reads the account again.
- `user.name` is the profile name, or the login if the profile has no name.
- `user.email` is the noreply address `<id>+<login>@users.noreply.github.com`. No private address goes into a commit.
- `GET /v1/logins` gives the value as `gitUser`. If GitHub does not give the account, `gitUser` is null and the gitconfig has no `[user]`.
- A setting in `.git/config` of a repository has priority.

## What an organization must do one time

1. Make a GitHub App in the organization. Set "Enable Device Flow". Give the repository permission "Contents: Read and write". No webhook is necessary.
2. Install the App on the repositories that sandboxes can use. This list is the outer limit of all sandboxes.
3. Give the client ID of the App to the deployment: `bun scripts/deploy-control.ts ... --github-client-id <id>`. The client ID is not a secret.

## Unattended work: installation tokens (preview)

A job with no engineer must not use the login of an engineer. For this work, a sandbox gets an agent identity (see `agent-identity.md`) with a Git policy. The Git proxy then uses an installation token of the GitHub App, not the user token. One GitHub App can serve all agent identities, or an identity can name a different App (see "More than one App"). For Azure DevOps, the credential is a managed identity of the control plane, not an App (see section 6 of `azure-devops-design.md`).

```
git in the sandbox ──(sandbox token)──▶ Git proxy ──(installation token of the identity)──▶ GitHub
                                           │
                                           └── App JWT, signed by Key Vault ──▶ GitHub API: installation, token request
```

1. The sandbox sends a normal Git request with its sandbox token.
2. The proxy finds the agent identity of the sandbox. If the identity has a Git policy for the Git host, the proxy uses the policy. If not, the proxy uses the login of the engineer, as before.
3. The proxy checks the policy. A repository that is not in the policy gets `403`. A push (`git-receive-pack`, the list of refs and the `POST`) with the access `read` gets `403`. These checks occur before a request to GitHub.
4. The proxy makes the App JWT (RS256, for 9 minutes at most). Key Vault signs it. The private key of the App never leaves Key Vault.
5. The proxy finds the installation of the App for the owner of the repository, and asks GitHub for an installation token. The request gives only the repositories of the policy for that owner, and the permission `contents: read` or `contents: write`.
6. The proxy sends the Git request with the token (HTTP Basic, user `x-access-token`). It keeps the token in memory for each App, identity, owner and policy, and gets a new token 5 minutes before the token expires. Two requests at the same time make one token request. The token never goes to the sandbox, to a log, or to the audit record.

If GitHub refuses the token request for all policy repositories of an owner (`422` or `404`), the proxy asks for a token for the requested repository only. For example, this occurs when the App is not installed on one repository of the policy. Thus one bad repository does not stop the other repositories. For 10 minutes after such a refusal, each token of that policy and owner has one repository. Then the proxy tries all repositories again.

If the Git host refuses a token (`401`), the proxy removes the token from memory. The sandbox gets `403` for that request. The next request gets a new token. The proxy does not try again in the same request.

A sandbox with no identity, or with an identity that has no Git policy for the host, uses the login of the engineer. Nothing changes for it.

### The three layers

| Layer | Who sets it | What it limits |
|---|---|---|
| The App installation | An administrator of the GitHub organization | The repositories where the App is installed, and the permissions of the App. This is the outer limit for all identities. |
| The scope of the token request | The control plane, from the policy | Each token has only the policy repositories of one owner, and only `contents: read` or `contents: write`. GitHub refuses all other repositories and operations for that token. |
| The policy in the control plane | The operator of the control plane, in `SAND_IDENTITIES` | The proxy refuses a repository that is not in the policy, and a push with the access `read`, before GitHub sees the request. |

### The Git policy

The policy is a part of the identity in `SAND_IDENTITIES`:

```json
{
  "name": "agent-nightly-build",
  "blueprint": "dev",
  "clientId": "<client ID of the agent identity>",
  "users": ["<Entra object ID of an engineer>"],
  "git": {
    "github.com": { "repositories": ["<owner>/<name>"], "access": "read" }
  }
}
```

- The key of `git` is the Git host, as in the address of the proxy (`/git/<host>/...`).
- `repositories`: 1 to 100 names `owner/name`. No wildcards. The proxy compares with no difference of upper case and lower case, and it ignores `.git` at the end.
- `access`: `read` (clone and fetch) or `write` (also push). The default is `read`.
- The value for a host can also be a list of policies (see "More than one policy for a host").
- The control plane does not start if the policy is not valid.
- If the control plane has no App key for the host, it refuses the Git requests of the identity to that host. It never uses the login of the engineer for an identity with a policy.

### What GitHub gives the sandbox

An error of GitHub (the App is not installed on the repository, or `401`, `403`, `404`, `422` for a token request) goes to the sandbox as `403`, with no detail of the token. A refusal of Key Vault gives `502`.

The audit record of a push has `credential: "installation"`, the name of the identity, and `app`: the name of the App, or `default` for the default App of the deployment. GitHub shows the App as the person who pushed.

### What an organization must do one time

1. Use the same GitHub App as for the user tokens. Give it the repository permission "Contents: Read and write".
2. Install the App on the repositories for unattended work. Make the list as short as possible: it is the outer limit.
3. Make a private key of the App on the settings page of the App. GitHub gives a `.pem` file.
4. Import the `.pem` file into a Key Vault with Azure RBAC, as a key that cannot be exported:
   `az keyvault key import --vault-name <vault> --name <key name> --pem-file <file>.pem --protection software`.
   Do not give `--exportable` or a release policy: with no such option, nobody can export the key.
   Then delete the `.pem` file from all computers. Do not keep a copy.
   Use a `--protection hsm` key in a Premium vault if your rules need a hardware key.
5. Give the App ID and the key identifier to the deployment:
   `bun scripts/deploy-control.ts ... --github-client-id <client ID> --github-app-id <App ID> --github-app-key https://<vault>.vault.azure.net/keys/<key name>/<version>`.
   The script gives the identity of the control plane the role "Key Vault Crypto User" on that key only. If the vault is not in the subscription of the deployment, the script shows the `az role assignment create` command for a person with the access.
6. Add a Git policy to each identity for unattended work (see above), and deploy with `--identities <file>`.

The control plane settings are `SAND_GITHUB_APP_ID` and `SAND_GITHUB_APP_KEY` (the key identifier, not a secret). `SAND_GITHUB_API` sets a different REST API address (the default is `https://api.github.com`, or `https://<host>/api/v3` for a GitHub Enterprise Server). The control plane gets the token for Key Vault with its managed identity.

To change the key, import a new version, deploy with the new key identifier, then delete the old key in GitHub.

## More than one App (preview)

One control plane can serve all environments with more than one GitHub App for a host. In GitHub, the installation list and the permissions are properties of an App. Thus an identity names its App to get a different outer limit.

### When to use it

Make one App for each class of permission, or for each team. Do not make one App for each agent identity: the Git policy of the identity already limits the repositories and the access.

| Use | The App |
|---|---|
| A team | One App for each team. Its installation list is the outer limit of all identities of the team. GitHub shows the name of the App of the team as the person who pushed. |
| A permission class | For example, one App with only "Contents: Read", installed on all repositories, for a security agent or for an agent that reads examples. GitHub refuses a push with its tokens, also if a policy has the access `write`. |

The default App of the deployment (`--github-app-id`, `--github-app-key`) stays. A policy with no `app` uses it.

### The format

The identities file (`SAND_IDENTITIES`) gets the table `gitApps`. A Git policy names an App of the table with `app`:

```json
{
  "blueprints": { "dev": "<client ID of the blueprint>" },
  "gitApps": {
    "team-a": { "host": "github.com", "appId": "<App ID>", "key": "https://<vault>.vault.azure.net/keys/<key name>/<version>" },
    "read-all": { "host": "github.com", "appId": "<App ID>", "key": "https://<vault>.vault.azure.net/keys/<key name>/<version>" }
  },
  "identities": [
    {
      "name": "agent-team-a-dev",
      "blueprint": "dev",
      "clientId": "<client ID of the agent identity>",
      "users": ["*"],
      "git": { "github.com": { "app": "team-a", "repositories": ["<owner>/<name>"], "access": "write" } }
    }
  ]
}
```

- The name of an App has only lower-case letters, digits and hyphens. The name `default` is for the default App of the deployment.
- `host`: the Git host of the App. `appId`: the App ID, or the client ID of the App. `key`: the identifier of the private key of the App in Key Vault. These values are not secrets.
- The control plane does not start if an App has an unknown key, a bad value, or a name two times. It also does not start if a policy names an App that is not in the table, or an App of a different host.
- A policy uses only its App. If the App is not installed on a repository, the sandbox gets `403`. The proxy never uses a different App for that repository.
- Each App has its own key, its own App JWT and its own tokens in memory. A token of one App never serves a policy of a different App.
- The token request has the access of the policy. If the App does not have that permission, GitHub refuses the token (`422`). Thus a policy with the access `write` and an App with only "Contents: Read" gets no token, also for a clone. Give such an identity the access `read`.
- The user tokens (`sand login github`, `--github-client-id`) do not change. They use one App for a host.
- The control plane needs `--github-client-id` (`SAND_GITHUB_CLIENT_ID`) for the Git proxy of the host, also if all identities use named Apps.

### More than one policy for a host

An identity can have a list of 1 to 10 policies for one host. Each policy has its own App, its own repositories and its own access. For example, a team App with the access `write` on the repositories of the team, and a reader App with the access `read` on other repositories:

```json
"git": {
  "github.com": [
    { "app": "team-a", "repositories": ["<owner>/<team repository>"], "access": "write" },
    { "app": "read-all", "repositories": ["<owner>/<other repository>", "<owner>/<example repository>"], "access": "read" }
  ]
}
```

- The value for a host is one policy object or a list of policies. One object is the same as a list with one policy.
- A repository is in one policy of the identity for that host at most. The control plane compares with no difference of case and ignores `.git`. The control plane does not start if a repository is in two policies.
- The proxy finds the one policy that has the repository of the request. Then the App and the access of that policy apply. A push to a repository of a policy with the access `read` gets `403`. A repository that is in no policy gets `403`. These checks occur before a request to GitHub.
- Each policy has its own tokens in memory. A token of one policy never serves a repository of a different policy.
- The audit record does not change. Its `app` is the App of the policy of the repository.

### What an organization must do one time

1. Make each App in GitHub. Give it only the permissions of its class: "Contents: Read" or "Contents: Read and write". These Apps do not need the device flow.
2. Install each App on its repositories.
3. Import the private key of each App into Key Vault, as for the default App (see above). Each App has its own key.
4. Add the table `gitApps` and the field `app` of the policies to the identities file. Deploy with `--identities <file>`.
   The script gives the identity of the control plane the role "Key Vault Crypto User" on the key of each App, with the same steps as for the default key. There are no new options: the file has the data.

## GitHub from a sandbox

Sand gives the sandbox Git only. Sand has no GitHub API path of its own. For GitHub API work (read, open, comment on, or review a pull request), the agent uses the GitHub tools of the MCP gateway (`github__*`). The sandbox reaches the gateway through the relay `/relay/<name>/mcp` of the control plane. See `mcp.md`.

The gateway (switchboard) selects the credential by the owner of the session:

| Session | Credential | Shown to GitHub as |
|---|---|---|
| A person (`user:*`) | The OAuth connection of the person in switchboard | The person |
| An agent identity (`agent:*`) | A `github-app` credential of switchboard (the GitHub App) | The GitHub App (a bot) |

The switchboard document `docs/mcp-credentials.md`, section 2.2, tells how to set the two credentials on the upstream `github`.

The rules for the agent do not change. The sandbox holds no GitHub token. The agent never runs `gh auth login` and never looks for a token. If a tool call is refused, the agent gives the message to the user and does not go around the refusal. If the gateway has no GitHub tools, the agent pushes a feature branch and gives the user the address from `sand-handoff`.

The decision is in the platform repository: `docs/adr/0004-github-from-sandboxes-through-the-gateway.md`.

## Key Vault setup

The control plane signs the App token with the App key in Key Vault. The key cannot be exported. Only the control plane uses it. Sandboxes never get the key, the App JWT, or an installation token.

These settings exist in this version:

| Setting | Value |
|---|---|
| `SAND_GITHUB_APP_ID` | The App ID of the default App. |
| `SAND_GITHUB_APP_KEY` | The key identifier: `https://<vault>.vault.azure.net/keys/<name>` with an optional version at the end (`/<32 hexadecimal characters>`). It is not a secret. |
| `SAND_GITHUB_CLIENT_ID` | The client ID of the same App. |
| `SAND_GITHUB_API` | Optional. The REST API. Default `https://api.github.com`. |
| `SAND_GITHUB_HOST` | Optional. A GitHub Enterprise Server. |

The deploy script gives `SAND_GITHUB_APP_ID` and `SAND_GITHUB_APP_KEY` from `--github-app-id` and `--github-app-key`. The identity of the control plane needs the role "Key Vault Crypto User" on that key. The deploy script gives the role. The steps to make and import the key are in "Unattended work: installation tokens", in "What an organization must do one time".

## Status

| Part | Status |
|---|---|
| Git proxy (clone, fetch, push) with the sandbox token | Done, with a test that runs the real `git` program on the two sides. |
| GitHub login in the control plane (device flow, refresh) | Done against a local copy of the GitHub endpoints. Not yet done against GitHub: it needs the GitHub App. |
| Git settings in the sandbox | Done. Not yet tested in a real sandbox against GitHub. |
| Audit of each push | Done. |
| Installation tokens for agent identities with a Git policy (preview) | Done against a local copy of the GitHub API and the Git endpoints, with the real `git` program, and with a local key in place of Key Vault. Not yet tested against GitHub and Key Vault. |
| More than one App for a host (preview) | Done against a local copy of GitHub with three Apps that have different installations and permissions. Not yet tested against GitHub and Key Vault. |

## Next steps

| Step | Content |
|---|---|
| Limits for each sandbox (GIT-3, GIT-5) | Built for a sandbox made by a session: `policy.git: "read"` (R-15, the first check of the Git proxy, `src/control/service.ts`) and `policy.repositories` (S7: `src/contract/session.ts`; the proxy check in `proxyDecision`, `src/control/git-access.ts`), required for a session that an agent host makes for a person and, after the window of 0.32.0, for one of an app-only service (`needsRunPolicy`, `src/control/sessions/api.ts`), narrowing updates only (`policyWidening`, `src/contract/session.ts`). See "The policy of a session". Not built: a list for a sandbox made with `sand new` or `POST /v1/sandboxes` (no session policy), and `sand new` setting it from the repositories of `--from`. |
| A list for the deployment, and approvals | Built (slices A1 and A2): a list of repositories for all sandboxes of a deployment, and an approval by the owner of the sandbox for a repository outside it. See `repository-approvals.md`. Not built: the card in the session (A3). |
| Author identity (GIT-4) | `sand new` sets `user.name` and `user.email` in the sandbox from the GitHub account of the engineer. |
| Azure DevOps (GIT-1, M2) | Slice 1 is built (preview): `sand login azure-devops`, the proxy and the gitconfig for all ADO URL forms. See `azure-devops-design.md` for the design and the next slices. |
| Unattended jobs: tests (GIT-6, DEC-3) | Test the installation tokens against GitHub and Key Vault. Add a check of the branch for a push (the App installation cannot limit branches). |
| Large pushes | Send the request body as a stream, with no 64 MB limit. |
| Git LFS | Permit the LFS batch API path. |
