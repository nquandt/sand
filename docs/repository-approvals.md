# Limits on repositories and approvals (design)

Status: accepted. The owner decided Q1 to Q6 on 2026-12-08 (section 10). Slices A1 and A2 are built (section 11,
"A1: built" and "A2: built").
The other slices are not built. It adds one limit to `repositories-design.md`: a
list of the repositories that a sandbox of a deployment can clone, and an approval by a person for a repository that
is not on the list. It uses the rules of `git.md` (the sandbox holds no Git token, the Git proxy adds the credential)
and the grant model of platform ADR 0012 (a connection is a grant, capabilities are off by default, a tool call can
ask for access and a person approves it).

The owner asked for it (2026-12-08): "add limits on what repos are cloneable in sandbox. And any repos agents try to
clone outside those filters are elicitation or approvals. I.e we would require either dev.azure.com/<org> or
github.com/nquandt in our sand deployment and maybe some others like microsoft or others we might decide to trust."

Marks: **[code]** means read in the code of `origin/main` (5240169), not run. **[not verified]** means a statement
about another program that we did not test.

The decisions of the owner are marked **Q1** to **Q6**. Section 10 lists them.

## 1. What happens today

- A person's sandbox can clone and fetch each repository that the person's login can read, on github.com and on
  the configured Azure DevOps organizations. It can push to each branch that is not protected [code].
- A public repository of any owner on github.com works through the proxy with the person's login (for example
  `octocat/Hello-World`) (`repositories-design.md`, section 1).
- Other hosts (gitlab.com, bitbucket.org, a private Git server) do not go through the proxy. Git goes directly to
  the internet with no credential. Egress is `open` by default, thus a public repository on such a host works.
- An agent identity can use only the repositories of its Git policy (`git.md`, "The Git policy") [code].
- The session API clones only `owner/name` on GitHub at creation (R1 and R4 change this).
- No part of Sand asks a person for an approval of Git access. The approvals that Sand has today are the tool
  approvals of the harness: the bridge sends `request.opened` (kind `permission`, `question`, `choice`, `plan`), the
  web shows a card, and `POST /v1/sessions/{id}/requests/{requestId}` sends the decision back to the bridge
  (`src/contract/session.ts`, `AgentRequest`, `RequestDecision`) [code]. The session gets the attention `approval`
  while such a request is open [code].
- Relay grants exist (`src/control/relay-grants.ts`, table `connection_grants`): a record with a source, an
  audience, an expiry, a revocation and `grant.create` and `grant.end` audit rows [code]. Only the kind `docker` is
  used.

## 2. The decisions

| # | Decision | Reason |
|---|---|---|
| D1 | A deployment setting `gitRepositories` holds two lists of patterns: `read` and `write`. | One place, set at deploy time by the operator, as `allowedUsers` and `identities`. |
| D2 | A pattern is a host and a path prefix on a segment boundary. No wildcard, no regular expression. | Easy to read and to audit. `github.com/nquandt` must not match `github.com/nquandt-x`. |
| D3 | The most restrictive layer wins. The list never gives access that the credential does not have. | The App installation, the person's rights in the Git host and the Git policy of an identity stay as they are. The list only removes access. |
| D4 | The Git proxy is the enforcement point. The session API checks the spec early for a clear error. | All clones that use a credential already go through the proxy. |
| D5 | With the list set, all `https://` and `ssh://` Git addresses go to the proxy (a catch-all `insteadOf`). | Then a clone from an unknown host also meets the list, and an approval is possible for it. |
| D6 | The list is complete only with egress `deny`. With egress `open` it is a guard rail, not a boundary. | An agent can go around the gitconfig. Section 5 tells how. |
| D7 | A repository that is not on the list gets `403` at once, with a message in the Git output, and a pending request. Git does not wait. | Section 6.4 gives the reasons. |
| D8 | The owner of the sandbox approves. For an agent owner (no person), the request is refused. | The person is the owner of the work and of the credential. An agent identity has its Git policy as its list. |
| D9 | An approval is a Git grant (ADR 0012): source the sandbox, audience the repository, access, expiry, revocation, audit. | One model for all access that Sand gives a sandbox. The same record is the per-sandbox list of R5. |
| D10 | An approval is read-only by default. Write is a separate approval. | A read does not change the repository. A write can. |
| D11 | Not set means no limit (as today). The POC sets the list at its next deploy. | No change for a deployment that does not ask for it. |

## 3. The list (D1, D2, D3)

### The setting

The deploy profile gets the key `gitRepositories`. The flag is `--git-repositories <JSON>`. The runtime variable is
`SAND_GIT_REPOSITORIES`. Example for the POC:

```json
"gitRepositories": {
  "read": ["github.com/nquandt", "dev.azure.com/fabrikam", "github.com/microsoft"],
  "write": ["github.com/nquandt", "dev.azure.com/fabrikam"],
  "outside": "ask"
}
```

| Field | Rule |
|---|---|
| `read` | 0 to 200 patterns. Clone and fetch are permitted for a repository that matches a pattern of `read` or `write`. |
| `write` | 0 to 200 patterns. Push is permitted only for a repository that matches a pattern of `write`. A `write` pattern is also a `read` pattern. |
| `outside` | `ask` (default) or `deny`. `ask`: a repository outside the list makes a pending request for the owner of the sandbox (section 6). `deny`: it is refused, with no request. |

- Not set, or `null`: no limit. The proxy does as today. This is the default (D11, Q5).
- Set with an empty `read` and an empty `write`: no repository without an approval.
- The control plane does not start if a pattern is not valid, or if a value is there two times.
- The profile holds no secret here. The list is not a secret.

### The pattern

A pattern is a repository key of `@sand/repo-key`, or the first part of one. The comparison is on whole segments
and does not see a difference of case. The proxy removes `.git` at the end.

| Pattern | Matches | Does not match |
|---|---|---|
| `github.com/nquandt` | `github.com/nquandt/sand`, `github.com/NQuandt/Footing` | `github.com/nquandt-tools/x`, `gitlab.com/nquandt/x` |
| `github.com/microsoft/vscode` | That repository only | `github.com/microsoft/vscode-docs` |
| `dev.azure.com/fabrikam` | All projects and repositories of the organization | Other organizations |
| `dev.azure.com/fabrikam/Platform` | All repositories of the project `Platform` | Other projects |
| `dev.azure.com/fabrikam/Platform/sand` | That repository only | — |
| `gitlab.com/group` | `gitlab.com/group/x`, `gitlab.com/group/sub/x` (subgroups) | `gitlab.com/group2/x` |
| `github.com` | All repositories on the host | Other hosts |

- All URL forms of one repository give one key (`@sand/repo-key`). Thus `fabrikam.visualstudio.com/...`,
  `ssh.dev.azure.com:v3/...` and `dev.azure.com/fabrikam/_git/...` all match `dev.azure.com/fabrikam`.
- A pattern with only a host (`github.com`) is permitted. Use it with care: it trusts all public repositories of
  the host.
- `*`, `?`, a regular expression, a URL with a scheme, or a credential in the pattern makes the start fail.

### How it combines with the other limits (D3)

A Git request must pass each layer. The most restrictive layer wins.

| Layer | Who sets it | What it limits |
|---|---|---|
| The credential: App installation, ADO permissions, the person's rights | The administrator of the Git host | The outer limit of the credential. A list or an approval never adds to it. |
| The deployment list (`gitRepositories`) | The operator of the Sand deployment | Which repositories any sandbox of the deployment can read or write. |
| Approval grants (section 6) | The owner of the sandbox | Add a repository to the deployment list, for one sandbox (or for the person, Q2). Never past the other layers. |
| The Git policy of an agent identity | The operator, in `SAND_IDENTITIES` | The repositories of the identity. |
| The per-sandbox list (R5) | The caller that made the sandbox | A shorter list for one sandbox, and read-only. |
| Protected branches | Fixed | No push to `main`, `master` or the default branch. |

Rules:

1. **Agent identities.** The deployment list also applies to an identity. The control plane writes a warning at
   start for each repository of a Git policy that the list does not match, and the proxy refuses it. An identity
   gets no approval: its Git policy is its list, and no person owns its work (D8).
2. **Service callers.** A service that acts for a person (`x-sand-on-behalf-of`) gets the person's list and the
   person's remembered approvals (Q2). It cannot approve. A repository outside the list in its session spec gets
   `403` with the code `needs_approval` and no clone (section 4).
3. **A local sandbox with no control plane** has no proxy. The list does not apply to it. This is not a change.

## 4. Creation-time clones (R1, R2, R4)

The session API (`POST /v1/sessions`, `repos`) and the CLI `sand new --repo` check each key of the spec before the
sandbox is made:

| Caller | Key on the list | Key outside the list |
|---|---|---|
| A person (CLI, web `/new`) | Clone. | The person typed the key. That is the approval. The control plane makes a sandbox grant (`read`, or `write` if the spec has `access: "write"`) with `via: "create"` and the audit record `git.access.approved`. The web `/new` shows a line "Not on the list of this deployment: Sand will give this sandbox access" before the person selects Create. |
| A service caller for a person | Clone. | `403 needs_approval`, before the sandbox is made. The message names the key and the list. The person can approve it ahead with `sand approve --remember <key>` (Q2). |
| A run with `policy.repositories` (S7), and an agent host that acts for a person (R-7) | Clone. | `403 not_allowed`, before the sandbox is made: no person is there to approve (platform ADR 0015, decision 4). |
| An agent owner (agent host) | Clone, if the Git policy also has it. | `403 forbidden`. |

- `--from <path>` copies a local checkout. It is not a clone, thus the list does not apply to the copy. The remote of
  the checkout gets a sandbox grant with `via: "create"`, as a typed key, because the person selected it. Thus a
  later `git fetch` in the sandbox works.
- The clone in the sandbox goes through the proxy as before. The proxy finds the grant and permits it.
- Submodules (R8) and LFS (R9) are Git requests to the proxy. Each submodule key meets the list as a separate
  repository. A submodule outside the list makes its own request (section 6).

## 5. The Git proxy and the hosts that it does not see (D4, D5, D6)

### What the proxy checks

The proxy finds the repository key of each request (`parseGitPath`, then `repoKey`). Before it asks for a credential:

1. A read (`info/refs?service=git-upload-pack`, `git-upload-pack`): the key must match `read` or `write`, or a live
   grant of the sandbox with `read` or `write`.
2. A write (`info/refs?service=git-receive-pack`, `git-receive-pack`): the key must match `write`, or a live grant
   of the sandbox with `write`.
3. Else: `403` with the code `needs_approval` (when `outside` is `ask` and the caller can ask) or `not_allowed`.
   A sandbox with `policy.repositories` (a run, S7) cannot ask: `not_allowed`, audit reason `not_in_deployment_list`
   ([git.md](git.md#the-policy-of-a-session)).
   The check is on `info/refs`, the first request of each Git command, thus Git stops before it sends data.

### All Git to the proxy (D5)

Today the gitconfig rewrites only `github.com` and the configured ADO organizations [code]. With the list set, the
gitconfig also rewrites all other addresses:

```ini
[url "https://<control plane>/git/github.com/"]
	insteadOf = https://github.com/
	insteadOf = git@github.com:
	insteadOf = ssh://git@github.com/
# ... the ADO rewrites, as today ...
[url "https://<control plane>/git/"]
	insteadOf = https://
	insteadOf = ssh://git@
[url "https://<control plane>/"]
	insteadOf = https://<control plane>/
```

- Git uses the longest `insteadOf` prefix that matches [not verified on the POC; this is the documented rule of
  `git-config`]. Thus `github.com` and ADO keep their rewrites, and each other host goes to `/git/<host>/<path>`.
- The last rewrite keeps the proxy address as it is: without it, a clone of a proxy address gets the prefix two
  times.
- `git@host:path` (the short SSH form) has no fixed prefix for an unknown host. It goes around the rewrite. Section
  5.3 tells what then occurs.
- For a host with no `GitHost`, the proxy needs the anonymous read of rule 4 of `repositories-design.md` (R7). The
  proxy then sends the read to `https://<host>/<path>` with no credential, only if the list or a grant permits the
  key. A write to such a host is refused. A host that asks for a credential gives `403`, as today.
- Without R7, the proxy refuses an unknown host with `404`, as today. Thus D5 depends on R7.

### What the list does not stop (D6)

With egress `open` (the default), the sandbox can reach each host directly. The list is then a guard rail: it stops
a normal `git clone` by an agent that follows instructions, and an agent that a prompt injection tells to clone a
repository. It does not stop an agent that tries to go around it:

- `git -c url.<x>.insteadOf=` or a change of `~/.gitconfig` or `~/.sand/gitconfig` (the agent owns the home folder).
- `git clone git@gitlab.com:x/y` (the short SSH form) to a host with no rewrite, with a key that the agent has.
- A download that is not Git: `curl` of a tar file from `codeload.github.com` or `api.github.com/repos/x/y/tarball`,
  `pip install` of an archive, `npm install` of a GitHub tar file.
- A package manager that runs `git` (for example `pip install git+https://...`) reads the gitconfig, thus it meets
  the list [not verified].

The proxy never gives a credential for a repository outside the list. Thus the list fully limits private
repositories and all writes in all modes: a private repository needs the credential, and the credential is only in
the control plane. The reads of public data are fully limited only with egress `deny`.

### A sandbox with egress `deny`

- The proxy is the only path for Git. The list applies to each Git command.
- `git@host:path` of an unknown host and `ssh://` to a host fail at the network (no egress). Only the HTTPS form
  through the proxy works.
- An approved repository on a host with no `GitHost` works through the anonymous read of the proxy (R7).
- A download that is not Git fails, as today with `deny`.

Thus "full enforcement" is: the list, plus egress `deny` (or `allow-list` with no Git host on it). Document this in
`deploy-new-tenant.md` when the list is built.

## 6. The approval (D7 to D10)

### 6.1 The flow

```
agent: git clone https://github.com/contoso/tool
  │
  ▼
proxy: key github.com/contoso/tool, not on the list, no grant
  ├─▶ pending request acc_7f3a (sandbox, key, read), audit git.access.requested
  ├─▶ a card in each open session of the owner on that sandbox, and in the Approvals list
  └─▶ 403 to Git, text/plain, the message below
agent: reads the message, tells the person, continues other work
person: Approve (this sandbox) on the card, or `sand approve acc_7f3a`
  ├─▶ grant grt_..., audit git.access.approved
  └─▶ a message to the agent: "github.com/contoso/tool: read access approved. Run the clone again."
agent: git clone again ─▶ proxy: grant found ─▶ clone, audit git.fetch (R13) with the grant ID
```

### 6.2 The message in the Git output

The proxy answers `info/refs` with `403` and `Content-Type: text/plain`. Git shows each line of a text/plain body of an
HTTP error with the prefix `remote:`, for a clone, a fetch, `ls-remote` and a push. Verified in slice A1 with Git
2.51 (Windows) and in the tests with the `git` of the test computer (`test/git-list.test.ts`: a real `git clone`
and `git push` through the control plane). Git does not show a body of another type (for example `text/html`), thus
the type must be `text/plain`. Not verified on the POC sandbox image. The text:

```
remote: sand: github.com/contoso/tool is not on the repository list of this deployment.
remote: sand: Sand asked the owner of this sandbox to approve read access (request acc_7f3a).
remote: sand: Do not try another way to get this repository. Tell the user, and do other work.
remote: sand: Sand sends you a message when the request is approved or denied. Then run the same command again.
fatal: unable to access 'https://github.com/contoso/tool/': The requested URL returned error: 403
```

Other texts, same form:

| Case | First line after the key |
|---|---|
| A request is already open | "The request acc_7f3a is open. Wait for the approval." |
| Denied (for 24 hours, then a new request is possible) | "The owner of this sandbox denied access. Do not try again." |
| `outside: "deny"` or an agent owner | "Access is not possible from this sandbox. Tell the user." |
| A push with a read grant only | "This sandbox has read access only. Sand asked for write access (request acc_...)." |

The hint of the sandbox (the `<!-- sand:begin -->` block of `CLAUDE.md` and `AGENTS.md`, `git.md`) gets one rule:
"If Git shows `sand: ... not on the repository list`, tell the user and continue other work. Do not go around it."

### 6.3 Who approves (D8)

| Owner of the sandbox | Approver |
|---|---|
| A person | That person: in the web (the card, the Approvals list) or in the CLI. An administrator cannot approve for another person (Q6). |
| A person, with a session that a service caller started for the person | The person. The service sees the refusal in its result. |
| An agent owner (agent host, Agent Plane) | Nobody. The request is refused (`not_allowed`) and recorded. The operator adds the repository to the Git policy and to the list. Agent Plane can later show these records to the operator of the agent. |

### 6.4 Fail at once, do not wait (D7)

The proxy does not hold the Git request open until a person decides. Reasons:

- A person can take minutes or hours. The tool call of the harness has a time limit (for example 2 minutes for a
  shell command in Claude Code [not verified for all harnesses]). The agent then sees a stopped command with no
  reason.
- The ingress of Azure Container Apps closes an HTTP request after 240 seconds [not verified for this deployment].
- One Git command makes more than one request (`info/refs`, then `git-upload-pack`). A hold must cover each.
- An open request keeps a replica of the control plane up. It must scale to zero (`minReplicas: 0`).
- A clear message lets the agent tell the person and do other work. A retry is cheap: Git starts again from the
  start.

### 6.5 The scope and the expiry of an approval (D9, D10, Q1, Q2, Q3)

| Option | Scope | Expiry | Recommendation |
|---|---|---|---|
| This sandbox (default) | The sandbox of the request | When the sandbox is removed, or after 30 days | Yes, the default. |
| Always for me | Each sandbox of the person, now and later | 90 days, then ask again | Yes, as a second button (Q2). |
| This session | — | — | No: a Git request has the sandbox token, not a session (`repositories-design.md`, section 4, rule 1). |

- Read is the default access. Write is a separate request: a push with only a read grant makes a new request for
  `write`. A write grant is for this sandbox only and has an expiry of 7 days (Q3). "Always for me" is for read only.
- A deny closes the request. The same key in the same sandbox gets the "denied" message for 24 hours, with no new
  request. Thus an agent cannot make the person answer again and again.
- An open request expires after 24 hours (audit `git.access.expired`).
- At most 10 open requests for each sandbox. More get `not_allowed` with the text "too many open requests".
- One open request for each sandbox, key and access. A retry while it is open makes no new request.
- A request names one repository key, never a pattern. A person cannot approve `github.com/contoso` from a card.
  To trust an owner or an organization, the operator adds it to the list.

### 6.6 The record

An approval is a Git grant. Use the table of R5 (one table for the two): `sandbox_git_grants`.

| Field | Value |
|---|---|
| `id` | `grt_` and 24 hexadecimal characters, as `connection_grants`. |
| `userId` | The owner of the sandbox. |
| `source` | The sandbox ID. For "Always for me": null, and the grant applies to each sandbox of the user. |
| `audience` | The repository key, for example `github.com/contoso/tool`. |
| `access` | `read` or `write`. |
| `via` | `spec` (R5 list of the caller), `create` (typed at creation), `approval` (a card or the CLI), `remembered` (Always for me). |
| `grantedBy` | The user ID of the person who approved, or the service. |
| `requestId` | The pending request, when there was one. |
| `createdAt`, `expiresAt`, `revokedAt`, `endReason` | As `connection_grants`. |

The pending request is a separate table `git_access_requests`: `id` (`acc_` and 24 hexadecimal characters),
`userId`, `sandboxId`, `key`, `access`, `status` (`open`, `approved`, `denied`, `expired`), `createdAt`,
`decidedAt`, `decidedBy`, `grantId`. No URL, no token, no file.

R5 (the per-sandbox list) then uses the same table: with `git.limitToRepos` on, a sandbox can use only the keys of
its live grants. With it off, the grants only add to the deployment list.

### 6.7 The API and the CLI

| Call | Who | What |
|---|---|---|
| `GET /v1/git-access?status=open` | A person | The person's requests. |
| `POST /v1/git-access/{id}` `{ decision: "approve" \| "deny", scope?: "sandbox" \| "person" }` | The owner of the request | Approve or deny. `scope: "person"` only for `read`. |
| `POST /v1/git-access` `{ key, access: "read", scope: "person" }` | A person | Approve a key ahead, before an agent or a service asks (Q2). |
| `GET /v1/git-grants`, `DELETE /v1/git-grants/{id}` | A person | List and revoke the person's grants. |
| `GET /v1/admin/git-access`, `DELETE /v1/admin/git-grants/{id}` | An administrator | All requests and grants; revoke (section 8). |

CLI:

```
sand approvals                       # the open requests, with sandbox, key, access, age
sand approve <id> [--remember]       # approve for this sandbox, or for each sandbox of the person
sand approve --remember <key>        # approve a key ahead
sand deny <id>
sand grants [<sandbox>]              # the live Git grants
sand revoke <grant id>
```

A revocation takes effect at the next Git request of the sandbox. A clone that runs at that time ends normally.

## 7. How the harness shows it

1. **The card.** The control plane opens a session request with the new kind `access`, in each open session of the
   owner on that sandbox (the same join as R13, `repositories-design.md`, section 4, rule 1). The request has the
   key, the access, and the options "Approve for this sandbox", "Always approve for me" (read only), "Deny". The
   session gets the attention `approval`, thus the session list and the notifications show it as for a tool
   approval.
2. **The source is the control plane, not the bridge.** `AgentRequest` gets a field `source: "control"`. The
   decision `POST /v1/sessions/{id}/requests/{requestId}` goes to the `git-access` API, not to the bridge. A decision
   in one session closes the card in the other sessions (`request.closed`).
3. **A sandbox with no session** (for example `sand exec ... git clone`): the request is in the Approvals list of
   the web header and in `sand approvals`. The person sees a count on the header.
4. **The message to the agent after a decision.** The control plane adds a `notice` item to the transcript (for the
   person) and sends a short text to the agent:
   - While a turn runs and the harness has `prompt.steer`: a steer message.
   - Else: a queued prompt from the control plane, attributed to the person who decided:
     "Sand: read access to github.com/contoso/tool is approved for this sandbox. Run the clone again." (or "denied").
   - The card has a check box "Tell the agent", on by default. Off: only the notice.
5. **Capabilities.** A harness needs nothing new: the agent reads the Git output and the message. The card and the
   prompt are control plane parts.

## 8. Audit and visibility

| Event | When | Fields |
|---|---|---|
| `git.refused` | A request outside the list and the grants, with no new pending request (deny mode, agent owner, already denied, too many), or outside `policy.repositories` of the session of the sandbox (S7, reason `not_in_run_policy`, checked after the list and before the grants: never a request; [git.md](git.md#the-policy-of-a-session)). Once for each sandbox, key and hour. | host, key, access, reason, credential type; `sessionId` for `not_in_run_policy` |
| `git.access.requested` | A new pending request. | request ID, sandbox, key, access |
| `git.access.approved` | A decision, or a grant `via: "create"`. | request ID, grant ID, scope, access, expiry, by |
| `git.access.denied` | A deny. | request ID, by |
| `git.access.expired` | An open request expires. | request ID |
| `grant.end` | A grant ends: expiry, revocation, sandbox removed. | grant ID, reason, by |
| `git.fetch` | A read that worked (R6, R13). | key, credential, and `grant` when the access came from a grant |
| `git.push` | As today, with `grant` when the access came from a grant. | — |

- The administrator page gets a section "Git access": open requests, decisions of the last 30 days, live grants
  ("Always for me" first), and the `git.refused` count for each key. An administrator can revoke a grant and deny an
  open request. An administrator cannot approve for another person (Q6).
- A key that many people approve is a candidate for the list. The page shows the keys with the most approvals.
- The records have keys only, never a URL, a token or a file.

## 9. Migration and defaults (D11, Q5)

- **Existing deployments.** `gitRepositories` not set: no change. The proxy, the gitconfig and the session API do
  as today.
- **New deployments.** The deploy script writes a warning when a deployment has Git hosts (a GitHub client ID or ADO
  organizations) and no `gitRepositories`: "All repositories that a login can read are open to sandboxes. Set
  gitRepositories to limit them." `deploy-new-tenant.md` gets the example of section 3.
- **The POC.** At the next deploy after slice A2, set the example of section 3 (`github.com/nquandt` and
  `dev.azure.com/fabrikam` for read and write, `github.com/microsoft` for read, `outside: "ask"`).
- **Upgrade note** (`docs/upgrades/`, with the release of A1): the profile key, the flag, the variable, the default
  (no limit), the pattern rules, and that existing sandboxes get the catch-all rewrite (A4) at their next prepare
  (`connectSandbox`), not before.
- **Sandboxes that exist at the deploy.** The list applies at once in the proxy. A repository that a sandbox cloned
  before and that is outside the list gets `needs_approval` at the next fetch or push. The person approves it once
  for that sandbox. To prevent this, the deploy can make a sandbox grant (`via: "create"`) for each owned key of the
  existing sandboxes (`sandbox_repositories`). Recommendation: do it, once, in the migration of A2.

## 10. The decisions of the owner

The owner decided each question on 2026-12-08, as recommended:

| # | Question | Decision |
|---|---|---|
| Q1 | The default scope of an approval: this sandbox, or each sandbox of the person? | This sandbox. A remembered approval is a second, explicit button. |
| Q2 | Permit "Always approve for me" (a remembered read grant for the person, 90 days)? | Yes, for read only (slice A6). It also lets a person approve a key ahead for a service run. |
| Q3 | Write outside the `write` list: permit an approval (this sandbox, 7 days), or never? | Permit it, for this sandbox only, 7 days, never remembered. An operator who wants "never" sets the key nowhere and `outside: "deny"`. |
| Q4 | Does the repository that a person selects at creation count as an approval? | Yes, for that sandbox, with an audit record and a warning line in the web. The person is the approver in all cases. |
| Q5 | Not set: no limit (as today), or deny by default for new deployments? | No limit, and the deploy script writes a warning. Make it required in a later major version if the warning is not enough. |
| Q6 | Can an administrator approve for another person? | No. An administrator can deny and revoke, and change the list by a deploy. |

## 11. Slices

| Slice | Content | Effort | Depends on |
|---|---|---|---|
| A1 | The setting (`gitRepositories`, profile key, flag, variable, start checks), the pattern matcher in `@sand/repo-key`, the proxy check for the hosts that it has (github.com, ADO), `outside: "deny"` only, the `403` text/plain message, `git.refused`, the warning for identity policies. The check of the spec in the session API. Tests with the real `git`, including that Git shows the `remote:` lines. | S | R1 and R4 (the keys in the spec). |
| A2 | Pending requests and grants: the tables `git_access_requests` and `sandbox_git_grants`, `outside: "ask"`, the `git-access` and `git-grants` API, `sand approvals`, `sand approve`, `sand deny`, `sand grants`, `sand revoke`, expiry, the limits, the audit records, grants `via: "create"` at creation and for existing sandboxes. | M | A1. |
| A3 | The harness: request kind `access` with `source: "control"` in the open sessions of the sandbox, the attention, the Approvals list of the web header, the message to the agent after a decision, the hint line in the sandbox. | M | A2, R13 (the join of a sandbox to its open sessions). |
| A4 | All Git to the proxy: the catch-all rewrites, the anonymous read of an unknown host for a key on the list or with a grant. Tests: gitlab.com through the proxy, the double prefix, a refused SSH short form. | S | A1, R7. |
| A5 | The administrator page "Git access", the revoke and deny of an administrator. `deploy-new-tenant.md`: the list and egress `deny` as full enforcement. | S | A2. |
| A6 | "Always approve for me" and the approval of a key ahead (if Q2 is yes). | S | A2. |

### A1: built

- `packages/repo-key/src/pattern.ts` (`@sand/repo-key/pattern`): the patterns (`repoPattern`), the matcher
  (`matchesPattern`, `listAccess`) and the check of the setting (`parseGitRepositories`). It is a file of its own, not
  in `index.ts`: the bridge of the base image imports `index.ts`, thus the image does not change.
- The setting: the profile key `gitRepositories`, the flag `--git-repositories <JSON>`, the variable
  `SAND_GIT_REPOSITORIES` (`infra/control.bicep` sets it only when it is not empty). A pattern that is not valid, a
  value two times, more than 200 patterns or an unknown field stops the deploy and the start of the control plane.
  With no list and a Git host, the deploy script writes the warning of section 9 (Q5).
- The proxy check (`src/control/git-list.ts`, `decideGitAccess`) runs in the Git proxy after the checks of the Git
  policy of an identity and before a credential is added. The key is the key of R13 (`gitReadKey`). A refused request
  never reaches the Git host, thus it never makes a read record of R13.
- **`outside: "ask"` in A1.** A1 makes no pending requests (they come with A2). A repository outside the list is
  refused with the same text as `deny`; the field `reason` of `git.refused` is `not_listed` (`deny` with
  `outside: "deny"`, `agent_owner` for an agent owner, `no_key` for a path with no key).
- **Q4 in A1.** A1 has no grant table. The simplest correct behaviour: the session API and `sand new --repo` refuse a
  key outside the list for each caller, also for a person, before the sandbox is made (`403 not_allowed`; `forbidden`
  for an agent host). The proxy would refuse the clone in the sandbox, thus a sandbox that cannot clone its
  repository is never made. A2 changes this for a person: the selection is the approval (a grant `via: "create"`).
  `GET /v1/repositories/check` gives `list: { read, write }` when the deployment has a list; the CLI uses it.
- `git.refused`: at most one record for each sandbox (or person), key and access in an hour, in the memory of each
  copy of the control plane. Fields: host, repository (the key), access, reason, credential (`login`, or the kind of
  the App of an identity), sandboxId.
- The start writes a warning for each repository of a Git policy of an identity that the list does not permit (with
  the access of the policy).
- Not in A1: the gitconfig catch-all of D5 (A4), the hint line in the sandbox (A3).

Fit with the slices of `repositories-design.md`:

- **R1, R4 (built now).** A1 checks the keys of their spec. No change to R1 or R4 is necessary; A1 adds the check
  after the spec is valid.
- **R13 (built now).** The proxy record of a read is the "used" signal. A refusal never makes a read record. A3 uses
  the R13 join of a sandbox to its open sessions. The `git.fetch` record gets the field `grant`.
- **R5.** R5 uses the table `sandbox_git_grants` of A2 (`via: "spec"`). Build A2 first, or build R5 with that table.
  R5 is the inner limit (the caller narrows), the list is the outer limit (the operator), an approval adds to the
  outer limit for one sandbox.
- **R7.** A4 needs it for hosts with no `GitHost`. R7 must check the list before an anonymous read.

Order: A1 after R1 and R4. Then A2 and A3 (the owner's request is the approval). A4 with R7. A5 and A6 when needed.

### A2: built

- **`outside: "ask"` only.** The requests and the grants exist only with `outside: "ask"`. With `outside: "deny"`
  the behaviour of A1 stays exactly: no request, no grant (a grant in the table is ignored), and a selection at
  creation outside the list is refused. Not set: no limit, no table is read.
- **The tables** (`src/control/sessions/schema.ts`, SQLite, `CREATE TABLE IF NOT EXISTS`): `git_access_requests`
  (`acc_` + 24 hex), `sandbox_git_grants` (`grt_` + 24 hex; `sandbox_id` may be null for the person-wide grant of
  A6, which A2 never writes) and `store_migrations` (the one-time marks). The logic is in
  `src/control/git-access.ts` (`GitAccessStore`, `proxyDecision`).
- **The proxy** (section 6.1). In this order: the list; a live grant of the sandbox (a `write` grant also gives
  read); a deny of the same key and access on the sandbox in the last 24 h (`403 not_allowed`, "The owner of this
  sandbox denied access. Do not try again."); the open request of the same key and access ("The request acc_... is
  open. Wait for the approval."); 10 open requests on the sandbox ("too many open requests (10). Tell the user.");
  else a new request (`git.access.requested`) and `403 needs_approval`. Each answer is `text/plain` with the header
  `x-sand-code`; Git shows each line as `remote: sand: ...`. The lines of a new request:

  ```text
  remote: sand: github.com/contoso/tool is not on the repository list of this deployment.
  remote: sand: Sand asked the owner of this sandbox to approve read access (request acc_...).
  remote: sand: Do not try another way to get this repository. Tell the user, and do other work.
  remote: sand: When the owner approves it, run the same command again.
  ```

  A push with a read grant only starts with "This sandbox has read access only to <key>." Only a sandbox token
  makes a request. An agent owner, a person and a service on the proxy get the A1 refusal. A request or an open
  request writes no `git.refused` (the request record is the record); a denied one, too many and the A1 refusals
  do. A fetch or push through a grant has the field `grant` in `git.fetch` and `git.push`.
- **Expiry** (lazy, at each read of the tables, with the clock of the control plane): an open request after 24 h
  (`git.access.expired`), a read grant after 30 days, a write grant after 7 days (`grant.end`, reason `expired`).
  The removal of a sandbox ends its grants (`grant.end`, reason `sandbox removed`) and expires its open requests.
- **Who decides (D8, Q6).** Only the owner of the sandbox: a request of another person is `404`. A sandbox token,
  a service caller and an agent host get `403` on each route of the approvals; an agent owner has no person, thus
  its sandboxes make no request (refused at once and recorded in `git.refused`, reason `agent_owner`).
- **The API.** `GET /v1/git-access?status=open|approved|denied|expired|all` (`{ requests }`, default `open`);
  `POST /v1/git-access/{id}` `{ decision: "approve" | "deny", scope?: "sandbox" }` (`{ request, grant }`; a
  decided or expired request is `409`; another scope is `400` until A6); `GET /v1/git-grants?sandbox=<id or name>`
  (`{ grants }`, the live grants); `POST /v1/git-grants` `{ sandboxId, repos }` (the selection at creation, below;
  `201 { grants: [{ repo, grant }] }`); `DELETE /v1/git-grants/{id}` (the revoke, at the next Git request).
- **The CLI.** `sand approvals [--all]`, `sand approve <acc_...>`, `sand deny <acc_...>`, `sand grants [sandbox]`,
  `sand revoke <grt_...>`, each with `--json`. `sand approve --remember` says that it comes in a later version (A6).
- **Q4.** A person who selects a repository outside the list at creation approves it for that sandbox: a read
  grant `via: "create"` (30 days) and `git.access.approved` with `via: "create"`. The session API and the web make it
  in the creation, before the clone. `sand new --repo` and `--from` ask for it with `POST /v1/git-grants` after the
  record of the sandbox and print "sand: <key> is not on the repository list of this deployment: your selection
  gives this sandbox read access". The web `/new` shows the line "Not on the list of this deployment: Sand will give
  this sandbox access." A service caller gets `403 needs_approval` (its selection is not an approval); an agent host
  gets `403 forbidden`. `GET /v1/repositories/check` gives `list: { read, write, outside }`.
- **The migration (section 9).** Once for each database (the mark `git-grants-from-sandbox-repositories` in
  `store_migrations`), at the first request after the start with a list and `outside: "ask"`; each request waits for
  it, thus a sandbox of the new version is never in it. For each owned key of `sandbox_repositories` that the list
  does not permit: a read grant `via: "migration"` for that sandbox (30 days, `git.access.approved`). Not for an agent
  owner, a removed sandbox or a key that the list permits. Used keys (R13, `sandbox_git_reads`) are never grants.
- Not in A2: the card in the open sessions, the Approvals list of the web and the message to the agent after a
  decision (A3); the deny and revoke of an administrator (A5); "Always approve for me" (A6).

## 12. A proposed note for platform ADR 0012

Status: **Proposed**, 2026-12-08. Not accepted. For the owner to move into the platform repository as an addendum
to ADR 0012, or as a new ADR, if it is accepted.

> **Outbound access is also a grant.** ADR 0012 covers connections to a sandbox. The same model covers access from a
> sandbox to an outside resource that Sand gives a credential for (first: a Git repository). The source is the
> sandbox, the audience is the resource (a repository key), with an access (`read`, `write`), an expiry, a
> revocation and an audit record. The operator of a deployment sets an outer list. A resource outside the list is
> refused at once, and a pending request goes to the person who owns the sandbox. That is the "asks a person first"
> of decision 2. A sandbox of an agent owner gets no approval: the policy of its identity is its list.
>
> Consequences: Agent Plane, Orchestra and Footing get `403 needs_approval` or `not_allowed` for a
> `workspace.repositories[]` key outside the list of the Sand deployment (ADR 0013). They show it as a refusal; they
> do not approve. A person can approve a key ahead for a service run.
