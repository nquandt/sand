# Repositories in a sandbox (design)

Status: slices R1, R2, R4 (see "Built: R1, R2, R4" in section 6), R13 (section 4) and the run policy of S7
(section 8) are built; the rest is a proposal. It answers the question "can a sandbox get an arbitrary Git repository?". It uses the rules of `git.md` (the sandbox holds no Git
token), the items S1 and S7 of platform ADR 0013 (typed agent runs), and the grant model of platform ADR 0012 (a
connection to a sandbox is a grant).

Marks: **[test]** means verified on the POC (sand 0.21.1, one Azure sandbox, 2026-12-08) or by a unit test.
**[code]** means read in the code of `origin/main` (8909091), not run.

## 1. Today

### The paths

| Path | Who | What it accepts | Limits |
|---|---|---|---|
| `sand new <name> --from <path>` | A person, CLI | A local Git checkout (with the work that is not committed). Repeatable. | Only a local path: `findLocalRepository` runs `git rev-parse` on the path, thus a URL fails before the sandbox exists [code]. The remote URL becomes a key on the sandbox record (`PUT /v1/sandboxes`, `repos`) for display and grouping only [code]. |
| Web `/new` with a new cloud sandbox | A person, web app | `owner/name` from the picker. The picker lists `GET /v1/repositories` (the GitHub login: at most 300, only repositories where the App is installed), and also takes a typed key [code]. | Same as the session API below. A typed URL or a host key (`dev.azure.com/...`) gets `400` [code]. An existing sandbox gets no clone: the web sends `repos: []` [code]. |
| `POST /v1/sessions` with `sandbox: { new: {} }` and `repos` | A person, a service caller (`x-sand-on-behalf-of`), the agent host | `[{ repo: "owner/name", baseBranch? }]` | GitHub only (`cloneHost()` is the `github` host) [code]. At most 5 (`MAX_CLONES`); the pattern `owner/name`; the folder is `name`, two equal folders give `400` [test: `test/repositories.test.ts`]. A plain `git clone` of the default branch, full depth, no submodules (`CLONE_SCRIPT`) [code]. `baseBranch` is stored but the clone does not use it [code]. Only for a new sandbox: with `sandboxId`, the repositories are recorded on the session and nothing is cloned [code]. A failed clone is an error line in the transcript; the agent starts all the same [test]. |
| The same, with an agent owner (agent host) | Agent Plane | The `owner/name` names of the Git policy of the identity | The proxy uses the App installation token (or, for ADO, a managed identity) and refuses a repository that is not in the policy (`403`) [code]. No login of a person, ever [code]. |
| `git clone` in the sandbox (the agent, or `sand exec <name> -- git clone ...`) | The agent, a person | Any URL | The gitconfig sends `github.com` (HTTPS and SSH forms) and the configured ADO organizations to the proxy [test]. All other hosts go directly to the internet, with no credential [test]. Egress is open by default. |

### What the proxy does with a clone [test unless marked]

Tests on the POC, in one sandbox of a person with a GitHub login:

| Case | Result |
|---|---|
| A public repository of another owner, where the Sand App is not installed (`octocat/Hello-World`) | Works through the proxy, `200`. GitHub lets the user token of the App read a public repository. |
| A repository of the person (`nquandt/sand`) | Works. |
| A repository that does not exist | `not found` (GitHub gives `404`; the proxy passes it). |
| `--depth 1` | Works. |
| `-b <branch>` | Works. |
| `--filter=blob:none` (partial clone), and the later fetch of a blob | Works (the proxy passes the `git-protocol` header). |
| `git fetch --depth 1 origin <commit>` | Works (GitHub permits a fetch of a commit ID). |
| A public GitLab repository (`gitlab.com/...`) | Works, directly, not through the proxy, anonymous. |
| Git LFS batch path (`<repo>.git/info/lfs/objects/batch`) | `404` from the proxy: only `info/refs`, `git-upload-pack` and `git-receive-pack` are permitted. The image also has no `git-lfs`. |
| Submodules | Not tested. A submodule URL on `github.com` gets the same rewrite, thus it goes through the proxy [code]. `CLONE_SCRIPT` does not use `--recurse-submodules` [code]. |
| A person with no GitHub login | The proxy gives `403 needs_login`, also for a public repository [code]. The clone at creation writes "No clone: you have no github.com login" [test: `test/repositories.test.ts`]. |
| An agent owner, repository not in the Git policy | `403 forbidden`, also for a public repository [code]. |
| Audit | The proxy writes `git.push` for each push. A clone or a fetch has no audit record [code]. |

## 2. The gaps

| # | Gap | What happens today |
|---|---|---|
| G1 | A ref: branch, tag or commit at creation | The clone takes the default branch. `baseBranch` is stored but not used. The agent must check out the ref itself. |
| G2 | Depth and partial clone at creation | A full clone. Large repositories make the sandbox slow to start. The proxy already permits shallow and partial clones. |
| G3 | A repository by URL or `owner/name` from the CLI | `--from` takes only a local path. A cloud sandbox from the CLI has no clone by key. The workaround is `sand exec <name> -- git clone ...`. |
| G4 | Repositories into a running sandbox | No API, no CLI command. The agent or `sand exec` must run `git clone`. A service caller cannot do it: `exec` is closed to services. The session gets no record of the repository. |
| G5 | A public repository with no login, or for an agent identity | `403`. A person must sign in to GitHub. An agent identity must list the repository in its Git policy. |
| G6 | Azure DevOps at creation | A `git clone` of an ADO repository in the sandbox already works through the proxy: the proxy, the login (Entra OBO) and the Git policies for ADO are built (`azure-devops-design.md`, slices 1 and 3; `src/control/azure-devops.ts`, `test/azure-devops.test.ts`) [code]. The POC sandbox had the ADO rewrites for all URL forms of its organization [test], and two ADO repositories were cloned this way (owner report). The clone at creation and the check of ADO keys (slice 2) are not: the session API takes only `owner/name` and only GitHub. |
| G7 | GitHub Enterprise Server or GHE.com | One GitHub host for each control plane (`SAND_GITHUB_HOST`). GitHub.com and a GHE host cannot be used together. |
| G8 | GitLab, Bitbucket, another HTTPS host with a token | No `GitHost` for them. A public repository works directly, with no proxy. A private repository needs a token, and the only way today is to put the token into the sandbox. That breaks the rule of `git.md`. |
| G9 | Git LFS | `404` on the LFS batch path; no `git-lfs` in the image. |
| G10 | Submodules | Not cloned at creation. A submodule on a host that the proxy does not know has G8. |
| G11 | A list of repositories and read-only for each sandbox (GIT-3, GIT-5, ADR 0013 S7) | A person's sandbox can read every repository of the person's login and push to every branch that is not protected. |
| G12 | Audit of reads | No record of a clone or a fetch. |
| G13 | More than 5 repositories | `400`. |
| G14 | A repository that the agent clones after the session starts | Not attributed to the session. The session list ("Repository" grouping) shows the session under "No repository". See section 4. |
| G15 | Azure DevOps REST (work items, `az boards`) from the sandbox | Refused: the proxy permits only the three Git paths, thus `_apis/...` gets `404` [code]. See section 7. |
| G16 | A limit on the repositories of a deployment, and an approval for a repository outside it | No limit: a sandbox can read each repository that the login can read, and each public repository. No part of Sand asks a person for Git access. See section 8 and `repository-approvals.md`. |

## 3. Proposal

### One repository spec

The CLI, the web app, the session API (people, service callers, agent host) and a later "add" call use one spec:

```json
"repos": [
  {
    "repo": "github.com/contoso/api",
    "ref": "release/2.4",
    "depth": 1,
    "filter": "blob:none",
    "into": "api",
    "submodules": false,
    "access": "read"
  }
]
```

| Field | Rule |
|---|---|
| `repo` | Required. A key of `@sand/repo-key` (`owner/name` means the GitHub host of the control plane; `<host>/<path>` for another host) or a Git URL. The control plane makes the key and drops a credential in a URL. A host that has no `GitHost` and no anonymous rule (section 5) gives `400`. |
| `ref` | Optional. A branch, a tag, or a commit ID (40 or 64 hexadecimal characters). Not there: the default branch. A commit ID is fetched with `git fetch origin <id>`, then checked out detached. `baseBranch` stays as an alias of a branch `ref`. |
| `depth` | Optional. 1 to 1000. Not there: full history. |
| `filter` | Optional. Only `blob:none` or `tree:0`. |
| `into` | Optional. The folder under `/workspace`. The pattern of a folder name; no `/`, no `.` or `..`. Not there: the last part of the key. |
| `submodules` | Optional, default `false`. `true` runs `git submodule update --init --recursive` with the same depth. Each submodule goes through the same rules (section 5). |
| `access` | Optional, `read` or `write` (default `write` for a person, as today). This is the per-sandbox list of S7: see section 5. |

The limit goes from 5 to 20 repositories. The clone runs one script with arguments, not a shell text made from the
fields: each field is checked first, then given as one `argv` item.

### Where the spec is used

| Caller | Shape |
|---|---|
| CLI | `sand new <name> --repo <key-or-url>[@<ref>] [--depth <n>]`, repeatable, next to `--from`. `--repo` clones in the sandbox through the proxy; `--from` copies a local checkout, as today. |
| CLI, a running sandbox | `sand clone <name> <key-or-url>[@<ref>] [--depth <n>] [--into <folder>]`. |
| Web `/new` | The picker as today. A typed URL or a host key is accepted when `GET /v1/repositories/check` says `reachable`. A ref field after a repository is selected. |
| Session API | `POST /v1/sessions`: `repos` takes the spec. The old `{ repo, baseBranch }` stays valid. |
| A running sandbox | `POST /v1/sandboxes/{id}/repos` with a list of specs. `202`, then progress in the activity timeline. Open to service callers, for a sandbox that they made. It adds the keys to the sandbox record. |
| Agent Plane, Orchestra, Footing | The same spec. It maps 1 to 1 to `workspace.repositories[]` (`ref`, `depth`) of ADR 0013. |

The map to `workspace.repositories[]` of platform ADR 0013:

| ADR 0013 | Sand spec | Note |
|---|---|---|
| `repo` (a key or a URL) | `repo` | Sand makes the key (`@sand/repo-key`) and drops a credential in a URL. |
| `ref` | `ref` | A branch, a tag or a commit ID. Absent: the default branch. |
| `depth` | `depth` | 1 to 1000. Absent: the full history. |
| (none) | `filter`, `into` | Sand options. A caller of ADR 0013 can leave them out. |
| (none) | `submodules`, `access` | Not built (R8, R5). The session API refuses an unknown field. |

## 4. Repositories that the agent clones later

### What happens today [code]

- The session gets its repositories only from its owner: the `repos` of the create call, or the `--from` remotes of
  the CLI (table `session_repositories`, "owned"). The GitHub authorization of the session list reads that table.
- The bridge also reports the `origin` remotes of `/workspace/*` (`src/bridge/repos.ts`), as keys, but only in its
  `hello`, when it starts. A clone after the start is not reported until the bridge starts again (a restart of the
  sandbox, or an update of the bridge). The report is display only (`session_reported_repositories`), because the
  agent controls `.git/config`.
- The web groups by `repos[0]` (`packages/ui-session/src/lib/grouping.ts`), with the owned keys first, then the
  reported keys. A session with no key is under "No repository".
- The proxy sees each clone and fetch with the sandbox token, but it keeps no record of a read.

Thus a session that starts with no repository, where the agent then clones, stays under "No repository".

### Options

| Option | For | Against |
|---|---|---|
| A. The Git proxy records each successful read (`git-upload-pack` with `200`) as (user, sandbox, host, repository key). | The control plane sees it; the agent cannot invent a key. It works at once, for each host that the proxy has (GitHub, ADO). It is the same data as the read audit (rule 8). | It does not see a clone that goes around the proxy (GitLab, an anonymous host). A `ls-remote` or a fetch of a repository that is then deleted also counts. |
| B. The bridge reports the remotes again, at the end of each turn, when the list changed. | It sees each folder, also from a host that the proxy does not know. | The agent controls the data: display only, as today. A delay until the turn ends. |
| C. A and B. | Each fills the gap of the other. | Two sources to show. |

**Recommendation: C, with A as the trusted source.** The proxy record (A) adds the key to the session as "used"
(trusted, the control plane saw it). The bridge report (B) stays display only, as today, and the bridge sends it
also at the end of a turn (a new `repos` message on the bridge channel, the same limits: 20 keys, no URL). A key that
is in both shows once.

### Rules

1. **Which session.** A Git request has the sandbox token, not a session. The proxy record goes to the sandbox
   (a new table `sandbox_git_reads`: user, sandbox, host, key, first time, last time). The sessions of the same
   owner on that sandbox that are not ended get the key, in the order of the first read. A session that starts
   later on the same sandbox gets the keys of the sandbox, as it does today with `sandbox_repositories`.
2. **More than one repository.** The list of a session has the owned keys first, then the used keys, then the
   reported keys. The grouping keeps `repos[0]`; the row shows the other keys (`extraRepos`), as today. A session
   is in one group only.
3. **Only a read that worked.** `403`, `404` and an error add nothing. Only `git-upload-pack` (the fetch of
   objects) counts; `info/refs` alone (`ls-remote`) does not.
4. **Not a grant.** A used key is for display, grouping and search. It gives no access, and it is not the list of
   rule 7. The GitHub authorization of the session list continues to read only the owned keys.
5. **An existing session.** No backfill from the proxy: it kept no data. The bridge report of the next start (or
   the first turn end after the update of the bridge) adds the folders that are there, as display only. An owner can
   also add a key by hand: a new field `repos` of `PATCH /v1/sessions/{id}` (today it takes only `title` and
   `archived`), which makes the key owned.

### Privacy and audit

- The record has keys only, never a URL (a URL can hold a token), and never a file or a commit.
- Only the owner of the session (and a service that made the sandbox, for its own sandboxes) sees the keys, as for
  the other repositories of a session.
- The record is the same row as the read audit of rule 8: one row for each sandbox and key, with the first and last
  time. The audit log gets one `git.fetch` record for each new row, not for each request.
- The record goes with the sandbox: `sand delete` removes it with the sandbox record; the audit record stays.

### R13: built

The section above says what was before R13. What the code does now:

- **The proxy record.** `gitRequest` (`src/control/service.ts`) records a `git-upload-pack` with `200` from a
  sandbox token: `SessionStore.recordGitRead` writes the row of (user, sandbox, host, key) in `sandbox_git_reads`,
  or updates `last_at` of the row that is there (one row for each key, compared in lower case). The key comes from
  `gitReadKey` (`src/control/git.ts`): `owner/name` for github.com, `dev.azure.com/<org>/<project>/<repo>` for each
  ADO URL form (`_git`, `ssh`, and the project-less form). `info/refs`, `git-receive-pack`, and an answer other than
  `200` (a `401` or `403` of the Git host becomes a `403` of the proxy, `404`, `5xx`) add nothing. A new row writes
  one `git.fetch` audit record (`host`, `repository` as the key, `sandboxId`, `credential`, and `identity` with a
  Git policy). An error of the record is logged and does not fail the Git request.
- **The join.** A new row adds the key to each open session (not archived) of the same owner with
  `current_sandbox_id` = the sandbox, in a new table `session_used_repositories` (at most 20 keys, in the order of
  the first read), and the session list gets a change. A session that starts on the sandbox later, or that moves to
  it, gets the keys of the sandbox. The used keys stay on the session: `sand delete` removes the rows of
  `sandbox_git_reads` of the sandbox (a new sandbox with the same ID starts with none), not the keys of its
  archived sessions. The session API gives them in a new field `usedRepos`, apart from `repos` (owned). No
  authorization reads `session_used_repositories`.
- **The bridge report.** The control plane says `repos: true` in the `welcome`; then the bridge discovers the
  remotes at each turn end and sends a `repos` message (20 keys) when the list differs from the last one it sent (or
  from its `hello`). A bridge does not send it to a control plane without the flag (an older control plane refuses
  an unknown message). **A change of the old rule:** a report now replaces the reported list (an empty list clears
  it), and the reported keys show after the owned and used keys; before, the first report stayed, and the reported
  keys were hidden when the session had owned keys. A folder that the agent removes thus leaves the list.
- **The order.** `repos` (owned), then `usedRepos`, then `reportedRepos`, each key once (in lower case): the store
  keeps each key in the first list that has it, and the web (`sessionRepos` in `packages/client-core/src/wire.ts`)
  merges the three lists in that order. The grouping keeps the first key; the header shows all.
- **By hand.** `PATCH /v1/sessions/{id}` takes `repos` (1 to 20 keys or URLs; a URL becomes its key, never stored as
  a URL). The keys are added to the owned list, after the ones the session has; a key that was used moves to owned.
  More than 20 owned keys, an item that is no key, or a service caller give `400` or `403`.
- **Tests.** `test/session-git-reads.test.ts` (the proxy with a fake Git host, the store, the join, the PATCH, the
  migration, the web grouping), `test/bridge-repos.test.ts` (the turn-end report), and `test/session-repos*.test.ts`.

## 5. Security rules

These rules do not change:

1. **No Git token in the sandbox.** Each clone that needs a credential goes through the proxy. The proxy adds the
   credential. A spec never carries a token, and a URL with a credential loses it.
2. **Protected branches.** A push to `main`, `master` or the default branch is refused, for each host and each
   credential type.
3. **The credential follows the owner.** A person: the person's login. An agent owner: the Git policy of its
   identity, never a person's login. A service caller acts for a person and gets the person's rights, never more.

The new rules:

4. **Anonymous read, only for public repositories, only on a known host.** When the caller has no login (G5), the
   proxy can send a read (`info/refs?service=git-upload-pack`, `git-upload-pack`) to a host in a short list
   (github.com and gitlab.com at first) with no `Authorization` header. A host that asks for a credential gives
   `403` to the sandbox, as today. A write is never anonymous. For an agent owner, an anonymous read of a repository
   that is not in its Git policy is a choice of the policy: a new field `publicRead: true`, default `false`. The
   default keeps "the policy is the full list".
5. **Each host has its credential type.** The `GitHost` interface already has `authorization()`. A new host type is
   one adapter:

   | Host | Person | Agent identity |
   |---|---|---|
   | github.com, GHE.com, GHE Server | GitHub App user token (device flow) | App installation token |
   | Azure DevOps Services | Entra OBO token | Managed identity |
   | GitLab (gitlab.com or self-managed) | OAuth application of GitLab (a login in the control plane) | Group or project access token, in Key Vault |
   | Bitbucket Cloud | OAuth consumer | Repository or workspace access token, in Key Vault |
   | Another HTTPS host | — | A token in Key Vault, named in the settings for one host and a list of path prefixes |

   A token in Key Vault is read only by the control plane. The sandbox sees only the proxy URL. The gitconfig
   rewrites only the hosts that the control plane has.
6. **More than one GitHub host.** `SAND_GITHUB_HOST` becomes a list. Each host has its own App, login and Git
   policies, keyed by host, as the Git policies already are.
7. **The list of a sandbox is a grant (ADR 0012).** The repositories of the spec are the Git grants of the sandbox.
   With the setting `git.limitToRepos` (on for service callers, off by default for people at first), the proxy
   refuses a repository that is not on the list, and refuses a push for an item with `access: "read"`. This is
   S7 of ADR 0013 and GIT-3, GIT-5 of `requirements.md`. `POST /v1/sandboxes/{id}/repos` adds grants; it is
   audited.
8. **Audit of reads.** The proxy writes `git.fetch` once for each repository and sandbox in a time window (not for
   each request), with the host, the repository, the credential type (`login`, `installation`, `managed-identity`,
   `anonymous`, `vault`).
9. **LFS through the proxy.** Permit `POST <repo>.git/info/lfs/objects/batch` and `.../locks*` with the same
   credential and the same read or write check. The batch answer has storage URLs with short signed links; the
   sandbox downloads them directly. That is a credential for one object, with a short life, and it is accepted.
   An upload with LFS is a write: the same push rules.

### Which gaps are safe to open

| Gap | Safe? | Why |
|---|---|---|
| G1, G2, G3, G4, G13 | Yes | Same credential, same proxy, same rules. Only the Git command changes. |
| G6 | Yes | The ADO proxy is built; this only removes the GitHub-only check at creation. |
| G7 | Yes | The same adapter for each host. |
| G9 | Yes, with rule 9 | The proxy keeps the credential; the signed links are for one object. |
| G10 | Yes | Each submodule goes through rules 1 to 8. |
| G5 | Yes, with rule 4 | Anonymous reads of public data only. Agent identities need `publicRead`. |
| G12 | Yes | It adds records only. |
| G8 | Yes, with rule 5 | Only with a host adapter or a Key Vault token. Never a token in the sandbox. |
| G11 | Needed before service callers clone with a person's login (ADR 0013, decision 7). | Without it, an agent in a service run can push with the person's rights. |

A note on egress: with the default egress `open`, an agent can reach a public Git host directly and can go around
the gitconfig with `git -c`. The proxy is the control for credentials, not for reads of public data. Egress `deny`
is the control for reads (`agent-identity.md`).

## 6. Slices

| Slice | Content | Effort |
|---|---|---|
| R1 | The spec in the session API: `ref` (branch, tag, commit), `depth`, `filter`, `into`; a checked script with arguments; `baseBranch` as an alias; limit 20. Tests with the real `git` on the two sides (as `test/azure-devops.test.ts`). | S |
| R2 | CLI `sand new --repo` (cloud and docker sandboxes) and the web ref field and typed URL. | S |
| R3 | `POST /v1/sandboxes/{id}/repos` and `sand clone`. Activity timeline, sandbox record, open to services for their sandboxes. | M |
| R4 | The ADO clone at creation (`azure-devops-design.md`, slice 2): host keys in the spec, `cloneHost` by key. | S |
| R5 | The per-sandbox list and read-only (rule 7, S7). Proxy check, setting, audit. Needed before a service run clones with a person's login. | M |
| R6 | Audit of reads (rule 8). | S |
| R7 | Anonymous public reads (rule 4) and `publicRead` in a Git policy. | S |
| R8 | Submodules at creation (`submodules: true`). | S |
| R9 | Git LFS: the proxy paths and `git-lfs` in the image (a new image recipe). | M |
| R10 | More than one GitHub host (GHE.com, GHE Server next to github.com). | M |
| R11 | GitLab host adapter (person login and Key Vault token). | M |
| R12 | Bitbucket and a generic HTTPS host with a Key Vault token. | L |
| R13 | **Built** ("R13: built" in section 4). Repositories that the agent clones later (section 4): the proxy record `sandbox_git_reads` and its join to the open sessions of the sandbox, the bridge report at the end of a turn, the list order owned, used, reported, and the `git.fetch` audit of R6. Tests: a session with no repository, a clone through the proxy, the session moves to the group of the repository. | M |

The slices A1 to A6 of `repository-approvals.md` add the limit of the deployment and the approvals (G16). A1 comes
after R1 and R4. R5 uses the grant table of A2. A4 needs R7.

### Built: R1, R2, R4

- **R1.** `POST /v1/sessions` with `sandbox: { new: {} }` takes `repos: [{ repo, ref?, depth?, filter?, into? }]`
  (`baseBranch` is an alias of `ref`; both with other values is a `400`). The checks are in `src/contract/repo-spec.ts`
  (`checkRepoSpecs`, exported by `@sand/contract`): a field that is not known, a ref that is not safe (no `..`, no
  `:`, no first `-`), a depth out of 1 to 1000, a filter that is not `blob:none` or `tree:0`, an `into` that is not a
  folder name, two repositories with the same folder (no difference of case), more than 20. Each gives a `400` with
  the field in the message. The clone runs `sh -c '<fixed prelude>' sh git ...`: the prelude is a constant, and each
  field is one `argv` item after `--` (`cloneSteps`). A commit ID: `git clone --no-checkout`, `git fetch origin <id>`,
  `git checkout --detach <id>`. A failed step adds an error notice for that repository and the other repositories
  still clone. An existing folder makes the clone fail (git refuses it); it is not overwritten. The session and the
  sandbox record keep the keys (and a branch or tag ref as the base branch, not a commit ID). "Start fresh" with no
  `repos` clones the keys of the old sandbox at their default branches.
- **R2.** `sand new <name> --repo <key-or-url>[@<ref>] [--depth <n>]`, repeatable. A difference from the table
  above: `sand new` makes the sandbox with `PUT /v1/sandboxes`, not with the session API, thus the CLI checks the
  specs with the same code, asks `GET /v1/repositories/check` for each repository before the sandbox exists (the
  answer now has `cloneUrl`, the address that the gitconfig of the sandbox sends to the Git proxy), then runs the
  same `cloneSteps` in the sandbox after it has its Git settings, and adds the keys to the sandbox record. It needs a
  control plane and a sandbox that connects at creation (a cloud sandbox, or `--harness` / `--credentials outside`).
  The text after the last `@` is the ref when the rest is a key or URL (`git@github.com:o/r.git` has no ref). The web
  `/new` has a ref field for each selected repository; a typed URL or key that is not in the list of the Git login is
  checked with `GET /v1/repositories/check`, and "Start" waits for `reachable`.
- **R4.** A key `dev.azure.com/<org>/<project>/<repo>` or an ADO URL clones
  `https://dev.azure.com/<Org>/<project>/_git/<repo>` (the casing of `SAND_AZURE_DEVOPS_ORGS`, because the
  gitconfig rewrite compares with case) into `/workspace/<repo>`, with the ADO login of the person; an organization
  that is not configured is a `400`. With no ADO login, a notice says so and the GitHub repositories still clone. The
  check uses the `_git` path of the upstream. No new image: `git` is in the image.

Order: R1, R2, R4 and R13 first (small, no new trust; R13 is the owner's request and includes R6). R5 before a service caller uses R3 with a person's login. R7 to
R12 when a team asks for them.

## 7. Open items

1. The default of `access` for a person: `write` (as today) or `read` with an opt-in. A change breaks the flow
   "the agent pushes a branch".
2. The window of the read audit (rule 8): one record a day for each sandbox and repository is a proposal.
3. The list of hosts for anonymous reads (rule 4): an administrator setting, or fixed.
4. Submodules: a test on the POC with a public repository that has submodules.
5. **Azure DevOps REST from the sandbox (G15).** An agent was asked to read a work item (`az boards
   work-item show`, a `curl` to `dev.azure.com/.../_apis/...`). Both fail: the proxy is for Git only, and the sandbox
   has no ADO token. Do not add REST paths to the Git proxy. Two ways fit the rules:
   - **The MCP path (preferred).** The Azure DevOps MCP server behind Switchboard, as `azure-devops-design.md`,
     slice 4, proposes, and as GitHub does today (`git.md`, "GitHub from a sandbox"). The credential stays in
     Switchboard (the person's OBO token, or a managed identity for an agent owner), and the Switchboard rules limit
     the tools (for example read work items only).
   - **A grant (ADR 0012).** A connection from the sandbox to `dev.azure.com/_apis` is a grant that Sand owns: the
     egress proxy adds the token of the person or of the identity, with an audit record, for a list of API paths.
     That is a larger change (the egress proxy must know the ADO paths), and it duplicates the MCP path. Use it only
     if a tool must call the REST API directly.

## 8. Limits on repositories and approvals

The owner asked for a list of the repositories that the sandboxes of a deployment can clone, and an approval by a
person for each repository outside it (G16). The design is in `repository-approvals.md`; the owner decided its
questions Q1 to Q6 on 2026-12-08 (section 10 there). Slice A1 (the list and the proxy check) and slice A2 (the
requests, the grants, `sand approve`) are built; the card in the session (A3) is not. In short:

- The deploy profile key `gitRepositories` has a `read` list and a `write` list of patterns (a host and a path prefix
  on segment boundaries, for example `github.com/nquandt` or `dev.azure.com/fabrikam`). Not set: no limit, as today.
- The Git proxy checks each request against the list and the Git grants of the sandbox, before it adds a credential.
  The most restrictive layer wins: the list never adds to the App installation, the person's rights or the Git
  policy of an identity.
- A repository outside the list gets `403` at once, with a `remote: sand: ...` message for the agent, and a pending
  request for the owner of the sandbox. The person approves in the session card or with `sand approve`. Git does not
  wait.
- An approval is a Git grant (ADR 0012) for one sandbox, read-only by default. Rule 7 (R5) uses the same grant
  record.
- With egress `open`, the list is a guard rail for public reads. It fully limits private repositories and writes,
  because the credential stays in the control plane. Full enforcement of reads needs egress `deny`.

### S7: the repositories of a run (built)

Platform ADR 0015 (decision 4, gap 1) adds a list for each sandbox on top of the list of the deployment: the
session policy `policy.repositories` ([git.md](git.md#the-policy-of-a-session)).

- The field: at most 20 repository keys of `@sand/repo-key` (`src/contract/session.ts:238`), one repository each, no
  wildcard or owner prefix, checked by `sessionPolicyProblem` (`src/contract/session.ts:262`). It is stored with the
  policy of the sandbox (`sandbox_policies.repositories`, `src/control/sessions/schema.ts:194`).
- The Git proxy: after the list of the deployment and before the approvals (`proxyDecision`,
  `src/control/git-access.ts:403-408`). A key outside it is refused for read and write with no request; audit
  `git.refused`, `reason: "not_in_run_policy"`, with `sessionId` (`src/control/service.ts:2333-2341`).
- A clone at create (`repos`) must be in the list, else 400 (`src/control/sessions/api.ts:1235-1238`).
- Required (with `git`) on a session with a sandbox that an agent host makes for a person, 400 `policy_required`
  (`src/control/sessions/api.ts:1175-1176`). An app-only service has a window: since 0.32.0 a missing policy gives
  201, `x-sand-deprecation: policy-required-next-minor` and the audit record `session.policy_missing`; it goes on in
  0.33.0, 0.34.0, 0.35.0 and 0.36.0, and a later release makes it 400 (`APP_RUN_POLICY_REQUIRED`, `src/control/sessions/api.ts:234`).
  Optional for a person's own session and for an agent owner.
- A later policy (`PATCH /v1/sessions/<id>`) can only narrow it (`policyWidening`, `src/contract/session.ts:300`).
- Not covered: a sandbox made with `sand new` or `POST /v1/sandboxes` has no session policy; the MCP tools of a
  gateway (`github__*`) are not checked against the list by Sand (the relay sends the policy as `x-sand-policy`, so
  the gateway can).
