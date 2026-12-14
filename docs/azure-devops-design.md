# Azure DevOps repositories (design, for review)

Status: slices 1 and 3 are built (preview); slices 2 and 4 are proposals. It covers requirement GIT-1 (Azure DevOps in M2) of
`docs/requirements.md`, and the "Azure DevOps" next step of `docs/git.md`. The rules of `docs/git.md` stay: the
sandbox holds no Git token, and Git in the sandbox goes through the Git proxy of the control plane.

## Goals

1. An agent in a sandbox runs a normal `git clone`, `git fetch` and `git push` on an Azure DevOps (ADO) repository,
   with any URL form that ADO gives: HTTPS, the old `*.visualstudio.com` form, and SSH.
2. `sand new --from <ADO URL>` and the web app (new session with a repository) work for ADO as for GitHub.
3. No ADO token and no personal access token (PAT) is in the sandbox or on the computer of the engineer. The
   engineer makes no PAT.
4. ADO shows the engineer as the person who pushed, and commits have the engineer as author (GIT-2, GIT-4).
5. The proxy code (smart HTTP, protected branches, audit, body limit) stays the same. ADO is a second `GitHost`.

## What already works

- `@sand/repo-key` (shared with orchestra) already gives one key for all ADO URL forms:
  `dev.azure.com/<org>/<project>/<repo>`. Sessions and orchestra projects can already store ADO repositories.
- The Git proxy, the gitconfig of the sandbox and the login vault take a list of `GitHost`s. The list has GitHub and,
  with `SAND_AZURE_DEVOPS_ORGS`, Azure DevOps (`AzureDevOpsHost`, slice 1).

## 1. The login: Entra on-behalf-of, no PAT, no device code

ADO accepts an Entra access token as `Authorization: Bearer <token>` for Git over HTTPS. The audience is Azure
DevOps (`499b84ac-1321-427f-aa17-267ca6975798`), scope `user_impersonation`.

The engineer already signs in to sand with Entra. Thus the control plane gets the ADO token with the
on-behalf-of (OBO) flow, from the Entra token that the CLI or the web app sends with each call:

1. The engineer runs `sand login azure-devops` (or clicks "Connect Azure DevOps" in the web app). There is no
   browser page and no code to type.
2. The control plane sends the caller's token to Entra (OBO grant) with the scope
   `499b84ac-1321-427f-aa17-267ca6975798/user_impersonation offline_access`. Its client credential is the federated
   credential that trusts the managed identity of the control plane, as for the agent identity blueprints
   (`src/control/agents.ts`). Thus there is no client secret.
3. Entra gives an access token (about 1 hour) and a refresh token. The control plane keeps them sealed in the login
   vault, as the GitHub login, under the provider name `azure-devops`.
4. If Entra refuses the OBO grant (for example `interaction_required` from a Conditional Access policy, or no admin
   consent), the control plane falls back by itself to the device code flow of the public client of the CLI
   (`SAND_CLI_CLIENT_ID`): the engineer opens the page and types the code, as for GitHub. Thus a tenant does not need
   to know its Conditional Access policies before it turns ADO on. The login keeps the client that got it
   (`via: "obo"` or `"device"`), and each refresh uses that client.
5. The refresh job renews the access token with the refresh token. Entra extends the refresh token at each use,
   thus an engineer who uses sand does not log in again. If the refresh fails (`invalid_grant`, `interaction_required`),
   the login gets the status "expired" and the proxy says `run "sand login azure-devops"`.

Why not the other options:

| Option | Why not |
|---|---|
| PAT of the engineer | A long-lived secret that a person makes and pastes. Many companies forbid or limit PATs. |
| Device code flow only (as GitHub) | Works, but it is one more browser step. OBO gives the same result from a sign-in the engineer already has. It is the automatic fallback if OBO is refused. |
| Token of the Azure CLI on the computer | The token would leave the computer and the control plane could not renew it. |

### What a tenant must do one time

1. Give the API app registration (`SAND_ENTRA_CLIENT_ID`) and the CLI app registration (`SAND_CLI_CLIENT_ID`, for the
   fallback) the delegated API permission "Azure DevOps / user_impersonation", and grant admin consent. The deploy
   script shows the commands.
2. The ADO organization must be connected to the same Entra tenant as sand.
3. Deploy with `--azure-devops-orgs <org>,<org>` (setting `SAND_AZURE_DEVOPS_ORGS`). This is the list of
   organizations that the proxy serves. A request for another organization gets 404, before any token is used.
   The deploy script also makes the federated credential of the service identity on the API app registration.

## 2. URL forms and the gitconfig

One `GitHost` with host `dev.azure.com` and upstream `https://dev.azure.com`. The gitconfig of the sandbox sends
each URL form to it. For each organization `<org>` of `SAND_AZURE_DEVOPS_ORGS`:

| URL form in the sandbox | Rewritten by `insteadOf` to |
|---|---|
| `https://dev.azure.com/<org>/...` | `<proxy>/dev.azure.com/<org>/...` |
| `https://<org>@dev.azure.com/<org>/...` (the "Clone" button of ADO adds the user name) | `<proxy>/dev.azure.com/<org>/...` |
| `https://<org>.visualstudio.com/...` and `.../DefaultCollection/...` | `<proxy>/dev.azure.com/<org>/...` |
| `git@ssh.dev.azure.com:v3/<org>/...`, `ssh://git@ssh.dev.azure.com/v3/<org>/...` | `<proxy>/dev.azure.com/<org>/ssh/...` |
| `<org>@vs-ssh.visualstudio.com:v3/<org>/...` | `<proxy>/dev.azure.com/<org>/ssh/...` |

The per-organization entries are needed because `insteadOf` matches a prefix, and the `<org>@` and
`<org>.visualstudio.com` forms have the organization before the path.

The SSH form has no `_git` (`v3/<org>/<project>/<repo>`). `insteadOf` cannot add it, thus the `ssh/` marker tells
the proxy to make the upstream path `<org>/<project>/_git/<repo>`. The proxy also accepts the short HTTPS form
`<org>/_git/<repo>` (the project has the name of the repository).

### Changes to the proxy path check

- `parseGitPath`: a segment may hold `%20` (ADO project and repository names may have spaces). No other `%`
  escape is permitted. The proxy keeps the encoded form for the upstream URL and the audit record.
- For the ADO host, the repository part must be `<org>/<project>/_git/<repo>` or the `ssh/` form above, and `<org>`
  must be in the list. Other paths get 404.
- `.git` at the end is removed for ADO (ADO refuses `<repo>.git`).

### Protected branches

The same rule: `main`, `master` and the default branch. The default branch comes from `symref=HEAD` in the
upload-pack advertisement. [not verified: ADO sends `symref=HEAD` in a protocol v0 advertisement. If it does not,
the proxy reads the default branch from the REST API `GET <org>/<project>/_apis/git/repositories/<repo>` with the
same token.] ADO branch policies stay the real protection; the proxy rule is the rule of sand for its agents.

## 3. Author identity

`account()` of the ADO host reads the claims of the ID token of the OBO answer (or `GET
https://app.vssps.visualstudio.com/_apis/profile/profiles/me`): `user.name` is the display name, `user.email` is
the e-mail address (or the UPN). ADO links a commit to a person by this address. There is no "noreply" address in
ADO. A setting in `.git/config` of a repository has priority, as today.

## 4. Clone at sandbox creation and the repository picker

Status: the clone at creation and the check are built (slice R4 of `repositories-design.md`). The ADO picker
(`listRepositories()` for the organizations) is not: the web app accepts a typed ADO URL or key after the check.

- `cloneTarget()` gives the host from the key. A key
  `dev.azure.com/<org>/<project>/<repo>` clones `https://dev.azure.com/<org>/<project>/_git/<repo>` into
  `/workspace/<repo>`.
- `GET /v1/repositories/check` (the check before a new session) uses the ADO host for an ADO key. It already
  looks up hosts by the first part of the key; the upstream path needs `_git`.
- `listRepositories()` (the picker of the web app): for each organization in the list,
  `GET https://dev.azure.com/<org>/_apis/git/repositories`. This step is optional for the first slice; the engineer
  can paste an ADO URL.
- `sand new --from <ADO URL>`: the CLI already sends the key. With no ADO login, the CLI says
  `run "sand login azure-devops"`, as for GitHub.

## 5. Pull requests and other API work

The proxy permits only the Git protocol, as for GitHub. An agent cannot reach the ADO REST API through it.

For the first slices, pull requests are made by a person, as for GitHub with no GitHub tools in the gateway: the agent pushes a
branch, and `sand-handoff` shows the ADO URL to open a pull request
(`https://dev.azure.com/<org>/<project>/_git/<repo>/pullrequestcreate?sourceRef=<branch>`).

Later: all ADO work other than Git (pull requests, comments, work items, pipelines) goes through MCP, not through
sand. The agent uses an Azure DevOps MCP server behind the MCP gateway of the deployment (switchboard), as for
GitHub. Switchboard has one Azure DevOps upstream, named `ado`, so the tools are `ado__<tool>` with either server:

- The sidecar (preset `azure-devops-local`, the standard of the POC since 2026-12-03): the Azure DevOps MCP server
  runs in switchboard's container app (a setting of switchboard's own deploy; the upstream names the organization
  in its URL). It needs only the delegated
  permission Azure DevOps `user_impersonation`, which most tenants can grant.
- The remote server (preset `azure-devops`, hosted by Microsoft, generally available since August 2026). It needs the
  enterprise app of the Azure DevOps MCP application in the tenant, which many tenants cannot enable. The gateway keeps the token and applies the
tool allow list and the tiers; the sandbox holds no token (MCP-3). Sand has no API path of its own for ADO, as for GitHub.

The identity that ADO shows depends on the owner of the sandbox in the gateway:

- A sandbox of a person (`user:`): the person, with their ADO connection in the gateway (keeps GIT-4).
- A sandbox of an agent identity (`agent:`): a managed identity of switchboard (section 6), not the agent identity.

The credential for each kind of owner is part of the switchboard design, not of this page. For people with the
sidecar, switchboard's app registration has Azure DevOps `user_impersonation`: it has no tool scopes, so a person has
all of their own ADO rights, and only switchboard's rules limit the tools. With the remote server, the app has granular
delegated scopes of the Azure DevOps MCP application (for example `repos.write`, `wit.write`, `pipelines.read`), not
the legacy `Ado.Mcp.Tools` (switchboard's `docs/presets/azure-devops.md`). No scope limits the managed identity of
agents: only switchboard's rules and its ADO groups do.

## 6. Unattended work (agent identities, GIT-6)

ADO accepts Entra tokens of service principals and managed identities that an administrator adds to the
organization. It does not accept an Entra agent identity (Agent ID, `#microsoft.graph.agentIdentity`): the
organization cannot add one as a user. Tested on 2026-12-02: the REST API and the "Add users" page both give
`VS403283: Could not add user '<client ID>' at this time.`

Thus the principal in ADO is a managed identity, and the agent identities share it. This is the model of the GitHub
App: the access of the managed identity in ADO is the outer limit, and the policy of each agent identity makes the
limit smaller. One principal serves 1 or 200 agents with no new object in Entra or in ADO for each agent.

There are two managed identities, one for each path, so that each path has only its own access in ADO:

| | `<prefix>-ado-git-id` | the MCP identity of switchboard |
|---|---|---|
| Assigned to | the control plane only | switchboard only |
| Used by | the Git proxy: clone, fetch, push | switchboard: the ADO MCP tools of agent sandboxes |
| The limit for each agent | the Git policy of the identity (below) | the rules of switchboard for `agent:<name>` |
| Repository permissions in ADO | Read, Contribute, Create branch | Read, Contribute to pull requests |

Thus the Git path can push a branch but cannot open a pull request, and the MCP path can open a pull request but
cannot push code. Give the permissions to an ADO group in each project (for example `sand-git-agents`), and put the
managed identity in the group. ADO shows the managed identity as the author of the push and of the pull request; the
audit of sand and of switchboard records the agent identity.

### The Git path (built)

- The Git policy gets the key `dev.azure.com`, with repositories in the form `<organization>/<project>/<repository>`.
  The proxy reads all URL forms of section 2 (`<org>/_git/<repo>` is `<org>/<repo>/<repo>`, `%20` is a space).
- The proxy uses the token of the managed identity (never the login of the engineer) for a sandbox whose identity
  has an ADO policy, with the same checks as for GitHub: the repository and the access of the policy, then the
  protected branches. One token serves all agent identities: ADO gives a token no repository limit.
- The default credential is the managed identity in `SAND_AZURE_DEVOPS_GIT_CLIENT_ID`. Deploy with
  `--azure-devops-git-identity`: the deploy makes `<prefix>-ado-git-id`, assigns it to the control plane, and shows
  the steps in ADO.
- A policy can name another managed identity with `app`, from the table `gitApps` of the identities file:

```json
{
  "gitApps": { "ado-read": { "host": "dev.azure.com", "managedIdentity": "<client ID>" } },
  "identities": [
    { "name": "agent-docs", "blueprint": "dev", "clientId": "<client ID>", "users": ["*"],
      "git": { "dev.azure.com": { "app": "ado-read", "repositories": ["contoso/Docs/handbook"] } } }
  ]
}
```

  The deploy script finds each such managed identity in the subscription and assigns it to the control plane.

To make the access more granular later, add a managed identity with less access in ADO, name it in `gitApps`, and
change `app` in the policies of some identities. This needs no change in the code: only the identities file, a
deploy (the assignment makes a new revision), and the ADO group. Keep the number of managed identities small: each
one is a user in ADO, with a license, and an assignment on the container app.

The MCP path is slice 4. Switchboard needs a credential for agent callers (its own managed identity) and its rules
with argument checks (for example, the `project` argument of each tool).

### What an administrator does in ADO, one time for each managed identity

1. Organization settings > Users > Add users: the managed identity, access level Basic.
2. In each project: a group with the repository permissions of the table, with the managed identity in it.
3. In the security of each project (Project settings > Permissions > the group): set "View project-level information"
   to Allow. A new group does not have it. Without it, Azure DevOps hides the project and refuses each clone with
   `TF401019`.

## 7. Slices

| Slice | Content |
|---|---|
| 1 | `AzureDevOpsHost` (OBO login, refresh, `authorization`, `account`), `SAND_AZURE_DEVOPS_ORGS`, proxy path rules, gitconfig rewrites, `sand login azure-devops`, deploy script option. Tests with a fake Entra and a fake ADO. |
| 2 | Clone at creation and the check for ADO keys (built: R4 of `repositories-design.md`), the "Connect Azure DevOps" button and the ADO picker in the web app, ADO hint in `sand-handoff`. |
| 3 | Git policies of agent identities for ADO, with a managed identity of the control plane (section 6). Built. |
| 4 | Not in sand: pull requests and other ADO API work through the ADO MCP server behind switchboard (section 5), with the MCP managed identity of switchboard for agent callers (section 6). |

## Not in this design

- Azure DevOps Server (on-premises). It does not take Entra tokens in the same way.
- ADO SSH keys. The sandbox has no SSH key; SSH URLs are rewritten to HTTPS through the proxy.
- The code search mirror of orchestra (track B4). It fetches with a GitHub App token today; an ADO fetch can use the
  OBO login or an agent identity, later.

## Answers and remaining risks

The answers for the first deployment: all repositories are in one ADO organization (many projects and
repositories), and that organization is connected to the same Entra tenant as sand. Thus a list with one
organization is correct.

1. **Conditional Access.** Not known. The design does not need the answer: OBO is tried first, and the device code
   flow is the automatic fallback (section 1).
2. **Refresh token life.** An Entra refresh token lives 90 days with no use. An engineer who does not use sand for 90
   days logs in again.
3. **`symref=HEAD` in the ADO advertisement** is not verified against ADO (see section 2). If ADO does not send it,
   only `main` and `master` are protected until the REST fallback is built.
4. **Not verified against ADO and Entra.** Slice 1 is tested with a local copy of Entra and of ADO (real `git` on
   the two sides). The first deployment is the first test against the real services.
5. **One Git identity.** The gitconfig has one `[user]`: the identity of the first Git login (GitHub before ADO). An
   engineer with both logins gets the GitHub noreply address also in ADO commits. A later change can use
   `includeIf "hasconfig:remote.*.url:..."` for each host.
